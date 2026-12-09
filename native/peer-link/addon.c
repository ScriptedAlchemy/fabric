#define _GNU_SOURCE
#include "engine.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/stat.h>
#include <unistd.h>

struct js_request {
    napi_deferred promise;
    napi_ref output, sample;
    void *bytes, *timings;
    bool owned;
};

enum { cached_reads = 64 };
static pthread_mutex_t read_cache_lock = PTHREAD_MUTEX_INITIALIZER;
static void *read_cache[cached_reads];
static size_t read_cache_size;

static void *get_read_buffer(void)
{
    pthread_mutex_lock(&read_cache_lock);
    void *bytes = read_cache_size ? read_cache[--read_cache_size] : NULL;
    pthread_mutex_unlock(&read_cache_lock);
    return bytes ? bytes : malloc(bulk_bytes);
}

static void release_read_buffer(napi_env env, void *bytes, void *hint)
{
    (void)env;
    (void)hint;
    pthread_mutex_lock(&read_cache_lock);
    if (read_cache_size < cached_reads) {
        read_cache[read_cache_size++] = bytes;
        bytes = NULL;
    }
    pthread_mutex_unlock(&read_cache_lock);
    free(bytes);
}

struct session {
    struct engine engine;
    napi_threadsafe_function signal_js;
    napi_ref owner;
    napi_deferred ready, closed;
    atomic_bool notified;
    bool started;
    struct js_request requests[lane_count][lane_slots];
};

static napi_value error_value(napi_env env, int error)
{
    napi_value message, result, code;
    napi_create_string_utf8(env, strerror(error), NAPI_AUTO_LENGTH, &message);
    napi_create_error(env, NULL, message, &result);
    napi_create_int32(env, error, &code);
    napi_set_named_property(env, result, "errno", code);
    return result;
}

static napi_value throw_error(napi_env env, int error)
{
    napi_throw(env, error_value(env, error));
    return NULL;
}

static napi_value number(napi_env env, double value)
{
    napi_value result;
    napi_create_double(env, value, &result);
    return result;
}

/* The backing store holds the read buffer until its last JavaScript view dies.
 * For short reads, expose only the initialized prefix and return the slab. */
static napi_value read_buffer(napi_env env, void *bytes, size_t length)
{
    napi_value result;
    if (length == bulk_bytes && napi_create_external_buffer(env, length, bytes, release_read_buffer, NULL, &result) == napi_ok) {
        return result;
    }
    napi_status status = napi_create_buffer_copy(env, length, bytes, NULL, &result);
    release_read_buffer(env, bytes, NULL);
    return status == napi_ok ? result : NULL;
}

static bool integer(napi_env env, napi_value value, uint32_t min, uint32_t max, uint32_t *output)
{
    double input;
    if (napi_get_value_double(env, value, &input) != napi_ok || !(input >= min && input <= max)) return false;
    *output = (uint32_t)input;
    return input == *output;
}

static bool uint64(napi_env env, napi_value value, uint64_t *output)
{
    bool lossless;
    return napi_get_value_bigint_uint64(env, value, output, &lossless) == napi_ok && lossless;
}

static bool address(napi_env env, napi_value value, struct sockaddr_in *result)
{
    char text[INET_ADDRSTRLEN];
    size_t size;
    result->sin_family = AF_INET;
    return napi_get_value_string_utf8(env, value, text, sizeof(text), &size) == napi_ok &&
        size < sizeof(text) && inet_pton(AF_INET, text, &result->sin_addr) == 1;
}

static void notify(struct engine *e)
{
    struct session *s = (void *)e;
    if (!atomic_exchange(&s->notified, true)) napi_call_threadsafe_function(s->signal_js, NULL, napi_tsfn_nonblocking);
}

static void field(napi_env env, napi_value result, const char *name, double value)
{
    napi_set_named_property(env, result, name, number(env, value));
}

static napi_value statistics(napi_env env, struct engine *e)
{
    napi_value result;
    napi_create_object(env, &result);
    field(env, result, "tid", e->tid);
    field(env, result, "descriptors", e->descriptors);
    field(env, result, "reservedBytes", e->registered);
    field(env, result, "rejectedProofs", e->rejected);
    field(env, result, "fallbacks", e->disk_fallbacks);
    field(env, result, "unsupportedNowait", e->unsupported_nowait);
    field(env, result, "uncachedNowait", e->uncached_nowait);
    field(env, result, "wakes", e->wakes);
    field(env, result, "requests", e->requests);
    field(env, result, "authNs", e->response_auth_ns);
    field(env, result, "postNs", e->response_post_ns);
    field(env, result, "failure", e->failure);
    unsigned slots = 0;
    if (!e->closed && e->ready) {
        for (unsigned i = 0; i < lane_count; i++) {
            for (unsigned j = 0; j < wire_slots; j++) {
                slots += e->lanes[i].send[j].used || e->lanes[i].receive[j].used || (j < lane_slots && e->lanes[i].pending[j].id);
            }
        }
    }
    field(env, result, "busySlots", slots);
    return result;
}

static bool drain_requests(napi_env env, struct session *s, bool spin)
{
    struct engine *e = &s->engine;
    bool waiting = false;
    for (unsigned lane = 0; lane < lane_count; lane++) {
        for (unsigned slot = 0; slot < lane_slots; slot++) {
            struct js_request *request = &s->requests[lane][slot];
            if (!request->promise) continue;
            int length;
            int status = link_take(e, lane, slot, request->bytes, request->timings, spin, &length);
            if (status == EINPROGRESS) { waiting = true; continue; }
            if (status) {
                if (request->owned) release_read_buffer(env, request->bytes, NULL);
                napi_reject_deferred(env, request->promise, error_value(env, status));
            } else {
                napi_value value = request->owned ? read_buffer(env, request->bytes, length) : number(env, length);
                if (value) napi_resolve_deferred(env, request->promise, value);
                else napi_reject_deferred(env, request->promise, error_value(env, ENOMEM));
            }
            if (request->output) napi_delete_reference(env, request->output);
            napi_delete_reference(env, request->sample);
            *request = (struct js_request){ 0 };
        }
    }
    return waiting;
}

static void signal_js(napi_env env, napi_value callback, void *context, void *data)
{
    (void)callback;
    (void)data;
    if (!env) return;
    struct session *s = context;
    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    atomic_store(&s->notified, false);
    if (s->ready && (e->ready || e->closed)) {
        if (e->ready) {
            napi_resolve_deferred(env, s->ready, statistics(env, e));
        } else {
            napi_reject_deferred(env, s->ready, error_value(env, e->failure ? e->failure : ECANCELED));
        }
        s->ready = NULL;
    }
    drain_requests(env, s, false);
    bool closed = e->closed;
    if (closed) napi_resolve_deferred(env, s->closed, statistics(env, e));
    pthread_mutex_unlock(&e->lock);
    if (closed) {
        if (s->started) pthread_join(e->thread, NULL);
        s->started = false;
        napi_release_threadsafe_function(s->signal_js, napi_tsfn_release);
        napi_delete_reference(env, s->owner);
    }
}

static struct session *session(napi_env env, napi_callback_info info, size_t count, napi_value *args)
{
    napi_value self;
    struct session *s;
    size_t argc = count;
    if (napi_get_cb_info(env, info, &argc, args, &self, NULL) != napi_ok || argc != count ||
        napi_unwrap(env, self, (void **)&s) != napi_ok || !s) {
        throw_error(env, EINVAL);
        return NULL;
    }
    return s;
}

static napi_value invoke(napi_env env, napi_callback_info info)
{
    napi_value args[8];
    struct session *s = session(env, info, 8, args);
    if (!s) return NULL;
    uint32_t op, scope, handle, bytes, spin;
    uint64_t offset;
    void *output = NULL, *sample;
    size_t output_size, sample_size;
    napi_valuetype output_type;
    if (!integer(env, args[0], op_read, op_write, &op) ||
        !integer(env, args[1], 0, UINT32_MAX, &scope) ||
        !integer(env, args[2], 0, UINT32_MAX, &handle) ||
        !uint64(env, args[3], &offset) || offset > INT64_MAX ||
        !integer(env, args[4], 0, bulk_bytes, &bytes) || bytes > INT64_MAX - offset ||
        ((op == op_close || op == op_truncate) && bytes) ||
        !integer(env, args[5], 0, 1000, &spin) ||
        napi_typeof(env, args[6], &output_type) != napi_ok ||
        napi_get_buffer_info(env, args[7], &sample, &sample_size) != napi_ok || sample_size != sizeof(struct timings)) {
        return throw_error(env, EINVAL);
    }
    bool owned = output_type == napi_undefined;
    if (owned) {
        if (op != op_read || bytes != bulk_bytes) return throw_error(env, EINVAL);
        output = get_read_buffer();
        if (!output) return throw_error(env, ENOMEM);
    } else if (napi_get_buffer_info(env, args[6], &output, &output_size) != napi_ok || output_size < bytes) {
        return throw_error(env, EINVAL);
    }
    struct engine *e = &s->engine;
    unsigned lane = bytes > small_bytes ? lane_bulk : lane_small, slot;
    struct frame request = { .op = op, .scope = scope, .handle = handle, .offset = offset, .requested = bytes,
        .length = op == op_write ? bytes : 0 };
    pthread_mutex_lock(&e->lock);
    int status = link_post(e, lane, request, output, owned ? output : NULL, &slot);
    pthread_mutex_unlock(&e->lock);
    if (status) {
        if (owned) release_read_buffer(env, output, NULL);
        return throw_error(env, status);
    }
    uint64_t until = now() + spin * 1000;
    int length;
    while (spin && now() < until) {
        if (pthread_mutex_trylock(&e->lock)) continue;
        link_poll_locked(e);
        status = link_take(e, lane, slot, output, sample, true, &length);
        pthread_mutex_unlock(&e->lock);
        if (status != EINPROGRESS) {
            if (status) {
                if (owned) release_read_buffer(env, output, NULL);
                return throw_error(env, status);
            }
            if (owned) {
                napi_value result = read_buffer(env, output, length);
                return result ? result : throw_error(env, ENOMEM);
            }
            return number(env, length);
        }
    }

    const struct js_request pending = { .bytes = output, .timings = sample, .owned = owned };
    struct js_request *wait = &s->requests[lane][slot];
    *wait = pending;
    napi_value promise;
    napi_create_promise(env, &wait->promise, &promise);
    if (!owned) napi_create_reference(env, args[6], 1, &wait->output);
    napi_create_reference(env, args[7], 1, &wait->sample);
    pthread_mutex_lock(&e->lock);
    struct pending *pending_slot = &e->lanes[lane].pending[slot];
    pending_slot->waiting = true;
    bool completed = pending_slot->received || atomic_load(&e->stopping);
    pthread_mutex_unlock(&e->lock);
    if (completed) notify(e);
    return promise;
}

// The batch submits all of its calls before giving them a shared spin budget.
static napi_value spin_batch(napi_env env, napi_callback_info info)
{
    napi_value args[1];
    struct session *s = session(env, info, 1, args);
    if (!s) return NULL;
    uint32_t spin;
    if (!integer(env, args[0], 0, 1000, &spin)) return throw_error(env, EINVAL);
    struct engine *e = &s->engine;
    uint64_t until = now() + spin * 1000;
    while (now() < until) {
        if (pthread_mutex_trylock(&e->lock)) continue;
        link_poll_locked(e);
        bool waiting = drain_requests(env, s, true);
        pthread_mutex_unlock(&e->lock);
        if (!waiting) break;
    }
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

static napi_value register_handle(napi_env env, napi_callback_info info)
{
    napi_value args[6];
    struct session *s = session(env, info, 6, args);
    if (!s) return NULL;
    uint32_t id, scope, fd;
    uint64_t expires;
    bool writable, gate;
    if (!integer(env, args[0], 1, UINT32_MAX, &id) ||
        !integer(env, args[1], 1, UINT32_MAX, &scope) ||
        !integer(env, args[2], 0, INT32_MAX, &fd) ||
        napi_get_value_bool(env, args[3], &writable) != napi_ok || !uint64(env, args[4], &expires) ||
        napi_get_value_bool(env, args[5], &gate) != napi_ok) {
        return throw_error(env, EINVAL);
    }
    struct stat stat;
    if (fstat(fd, &stat)) return throw_error(env, errno);
    if (!S_ISREG(stat.st_mode)) return throw_error(env, EINVAL);
    int copy = fcntl(fd, F_DUPFD_CLOEXEC, 0);
    if (copy < 0) return throw_error(env, errno);
    struct engine *e = &s->engine;
    struct handle *handle = &e->handles[(id - 1) % max_handles];
    pthread_mutex_lock(&e->lock);
    bool allowed = !atomic_load(&e->stopping) && handle->fd < 0;
    if (allowed) {
        handle->id = id;
        handle->fd = copy;
        handle->scope = scope;
        handle->writable = writable;
        handle->gate_read = gate;
        handle->expired = false;
        atomic_store(&handle->expires, expires);
        e->descriptors++;
        if (e->ready) link_wake(e);
    }
    pthread_mutex_unlock(&e->lock);
    if (!allowed) { close(copy); return throw_error(env, EINVAL); }
    return number(env, id);
}

static napi_value renew(napi_env env, napi_callback_info info)
{
    napi_value args[2];
    struct session *s = session(env, info, 2, args);
    if (!s) return NULL;
    uint32_t id;
    uint64_t expires;
    if (!integer(env, args[0], 1, UINT32_MAX, &id) ||
        !uint64(env, args[1], &expires)) return throw_error(env, EINVAL);
    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    struct handle *handle = &e->handles[(id - 1) % max_handles];
    uint64_t previous = atomic_load(&handle->expires);
    bool current = handle->id == id && handle->fd >= 0 && now() < previous;
    if (current) {
        atomic_store(&handle->expires, expires);
        if (e->ready && expires < previous) link_wake(e);
    }
    pthread_mutex_unlock(&e->lock);
    napi_value result;
    napi_get_boolean(env, current, &result);
    return result;
}

static napi_value metadata(napi_env env, napi_callback_info info)
{
    napi_value args[3];
    struct session *s = session(env, info, 3, args);
    if (!s) return NULL;
    uint32_t scope, id;
    bool acquire;
    if (!integer(env, args[0], 1, UINT32_MAX, &scope) || !integer(env, args[1], 1, UINT32_MAX, &id) ||
        napi_get_value_bool(env, args[2], &acquire) != napi_ok) return throw_error(env, EINVAL);
    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    int fd = -1;
    int status = acquire ? link_borrow(e, scope, id, &fd) : link_return(e, scope, id) ? 0 : EBADF;
    pthread_mutex_unlock(&e->lock);
    return status ? throw_error(env, status) : number(env, fd);
}

static napi_value retire(napi_env env, napi_callback_info info)
{
    napi_value args[2];
    struct session *s = session(env, info, 2, args);
    if (!s) return NULL;
    uint32_t scope, id;
    if (!integer(env, args[0], 1, UINT32_MAX, &scope) || !integer(env, args[1], 1, UINT32_MAX, &id)) return throw_error(env, EINVAL);
    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    struct handle *handle = link_handle(e, scope, id);
    bool active = handle && handle->fd >= 0;
    if (active && atomic_exchange(&handle->expires, 0)) link_wake(e);
    pthread_mutex_unlock(&e->lock);
    napi_value result;
    napi_get_boolean(env, active, &result);
    return result;
}

static napi_value stats(napi_env env, napi_callback_info info)
{
    struct session *s = session(env, info, 0, NULL);
    if (!s) return NULL;
    pthread_mutex_lock(&s->engine.lock);
    napi_value result = statistics(env, &s->engine);
    pthread_mutex_unlock(&s->engine.lock);
    return result;
}

static napi_value stop(napi_env env, napi_callback_info info)
{
    struct session *s = session(env, info, 0, NULL);
    if (!s) return NULL;
    link_stop(&s->engine);
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

static void finalize(napi_env env, void *data, void *hint)
{
    (void)env;
    (void)hint;
    struct session *s = data;
    struct engine *e = &s->engine;
    close(e->signal);
    pthread_cond_destroy(&e->disk_ready);
    pthread_mutex_destroy(&e->lock);
    free(s);
}

static bool poll_policy(napi_env env, napi_value value, enum poll_policy *policy, uint32_t *tail_us)
{
    if (integer(env, value, 0, max_tail_us, tail_us)) return true;
    char name[16];
    size_t length;
    if (napi_get_value_string_utf8(env, value, name, sizeof(name), &length) != napi_ok) return false;
    if (length == 8 && !memcmp(name, "adaptive", length)) *policy = poll_adaptive_tail;
    else if (length == 4 && !memcmp(name, "open", length)) *policy = poll_open_handles;
    else return false;
    return true;
}

static napi_value start(napi_env env, napi_callback_info info)
{
    size_t argc = 6;
    napi_value args[6];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    struct sockaddr_in local = { 0 }, remote = { 0 };
    uint32_t port, tail_us = default_tail_us;
    enum poll_policy policy = poll_fixed_tail;
    void *key;
    size_t key_size;
    if (argc < 4 || argc > 5 || !address(env, args[0], &local) || !address(env, args[1], &remote) ||
        !integer(env, args[2], 0, UINT16_MAX, &port) ||
        napi_get_buffer_info(env, args[3], &key, &key_size) != napi_ok || key_size != key_bytes ||
        (argc == 5 && (port || !poll_policy(env, args[4], &policy, &tail_us)))) return throw_error(env, EINVAL);
    struct session *s = calloc(1, sizeof(*s));
    if (!s) return throw_error(env, ENOMEM);
    struct engine *e = &s->engine;
    e->local = local;
    e->remote = remote;
    e->remote.sin_port = htons(port);
    e->server = !port;
    e->poll_policy = policy;
    e->tail_ns = policy == poll_open_handles ? 0 : tail_us * 1000;
    e->notify = notify;
    memcpy(e->key, key, sizeof(e->key));
    for (unsigned i = 0; i < max_handles; i++) e->handles[i].fd = -1;
    pthread_mutex_init(&e->lock, NULL);
    pthread_cond_init(&e->disk_ready, NULL);
    e->signal = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
    uint16_t listening;
    if (e->signal < 0 || (e->server && !link_listen(e, &listening))) {
        int error = errno;
        link_release(e);
        finalize(env, s, NULL);
        return throw_error(env, error);
    }

    napi_value object, name, ready, closed;
    napi_create_object(env, &object);
    napi_create_string_utf8(env, "Fabric peer link", NAPI_AUTO_LENGTH, &name);
    napi_status created = napi_create_threadsafe_function(env, NULL, NULL, name, 1, 1, NULL, NULL, s, signal_js, &s->signal_js);
    if (created != napi_ok) {
        link_release(e);
        finalize(env, s, NULL);
        return throw_error(env, EIO);
    }
    napi_wrap(env, object, s, finalize, NULL, NULL);
    napi_create_reference(env, object, 1, &s->owner);
    napi_create_promise(env, &s->ready, &ready);
    napi_create_promise(env, &s->closed, &closed);
    napi_set_named_property(env, object, "ready", ready);
    napi_set_named_property(env, object, "closed", closed);
    if (e->server) field(env, object, "port", listening);
    const napi_property_descriptor methods[] = {
        { .utf8name = "invoke", .method = invoke },
        { .utf8name = "spin", .method = spin_batch },
        { .utf8name = "register", .method = register_handle },
        { .utf8name = "renew", .method = renew },
        { .utf8name = "metadata", .method = metadata },
        { .utf8name = "retire", .method = retire },
        { .utf8name = "stats", .method = stats },
        { .utf8name = "stop", .method = stop }
    };
    napi_define_properties(env, object, sizeof(methods) / sizeof(methods[0]), methods);
    int status = pthread_create(&e->thread, NULL, link_progress, e);
    if (status) {
        e->failure = status;
        e->closed = true;
        link_release(e);
        notify(e);
    } else {
        s->started = true;
    }
    return object;
}

static napi_value clock_now(napi_env env, napi_callback_info info)
{
    (void)info;
    napi_value result;
    napi_create_bigint_uint64(env, now(), &result);
    return result;
}

NAPI_MODULE_INIT()
{
    if (ibv_fork_init()) return throw_error(env, errno);
    const napi_property_descriptor methods[] = {
        { .utf8name = "start", .method = start },
        { .utf8name = "now", .method = clock_now },
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}
