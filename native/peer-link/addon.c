#define _GNU_SOURCE
#include "engine.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/stat.h>
#include <unistd.h>
#include <uv.h>

struct js_request {
    napi_deferred promise;
    napi_ref output, sample;
    void *bytes, *timings;
    void *buffer_hint;
    size_t capacity;
    uint64_t submitted, hot_until;
    bool owned;
};

struct retirement {
    struct retirement *next;
    uint32_t scope, id;
    napi_deferred done;
};

enum { cached_reads = 64 };
static pthread_mutex_t read_cache_lock = PTHREAD_MUTEX_INITIALIZER;
static void *read_cache[cached_reads];
static size_t read_cache_size;

static void *get_read_buffer(size_t size)
{
    // Ordinary 9P payloads are 4 KiB to roughly 1 MiB. Keep full-size slabs in the reusable pool, but allocate
    // smaller owned buffers at the requested size so a 4 KiB read does not retain a 1 MiB backing store.
    if (size < bulk_bytes) return malloc(size);
    pthread_mutex_lock(&read_cache_lock);
    void *bytes = read_cache_size ? read_cache[--read_cache_size] : NULL;
    pthread_mutex_unlock(&read_cache_lock);
    return bytes ? bytes : malloc(bulk_bytes);
}

static void release_read_buffer(napi_env env, void *bytes, void *hint)
{
    (void)env;
    if (!hint) { free(bytes); return; }
    size_t *size = hint;
    if (*size == bulk_bytes) {
        pthread_mutex_lock(&read_cache_lock);
        if (read_cache_size < cached_reads) {
            read_cache[read_cache_size++] = bytes;
            bytes = NULL;
        }
        pthread_mutex_unlock(&read_cache_lock);
    }
    free(size);
    free(bytes);
}

struct completion_watch {
    uv_poll_t poll;
    int fd;
};

struct session {
    struct engine engine;
    napi_env env;
    napi_async_context async;
    struct completion_watch *watch;
    double direct_wakes;
    uv_idle_t *hot;
    uint64_t hot_until, last_command, command_gap, reply_time;
    napi_threadsafe_function signal_js;
    napi_ref owner, command;
    napi_deferred ready, closed;
    atomic_bool notified;
    bool started;
    struct js_request requests[lane_count][lane_slots];
    struct retirement *retirements;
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

/* The backing store is the size the read asked for, or a full slab for a bulk-sized read, and stays alive until its
 * last JavaScript view dies. The external buffer length is the initialized prefix, so a short read cannot expose
 * stale bytes. */
static napi_value read_buffer(napi_env env, void *bytes, size_t length, size_t capacity, void *hint)
{
    napi_value result;
    if (length <= capacity && napi_create_external_buffer(env, length, bytes, release_read_buffer, hint, &result) == napi_ok) {
        return result;
    }
    napi_status status = napi_create_buffer_copy(env, length, bytes, NULL, &result);
    release_read_buffer(env, bytes, hint);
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
    unsigned mounts = 0;
    for (unsigned i = 0; i < max_mounts; i++) mounts += e->mounts[i].scope && e->mounts[i].root >= 0;
    field(env, result, "mounts", mounts);
    unsigned pages = 0;
    for (unsigned i = 0; i < max_directory_pages; i++) pages += e->pages[i].ticket != 0;
    field(env, result, "directoryPages", pages);
    field(env, result, "reservedBytes", e->registered);
    field(env, result, "rejectedProofs", e->rejected);
    field(env, result, "fallbacks", e->disk_fallbacks);
    field(env, result, "ownedReads", e->owned_reads);
    field(env, result, "unsupportedNowait", e->unsupported_nowait);
    field(env, result, "uncachedNowait", e->uncached_nowait);
    field(env, result, "wakes", e->wakes);
    field(env, result, "requests", e->requests);
    field(env, result, "authNs", e->response_auth_ns);
    field(env, result, "postNs", e->response_post_ns);
    field(env, result, "failure", e->failure);
    field(env, result, "admittedOperations", e->admissions.accepted);
    field(env, result, "expiredOperations", e->admissions.expired);
    field(env, result, "lateAdmissions", e->admissions.late);
    field(env, result, "lastAdmissionNs", e->admissions.admitted.time);
    field(env, result, "lastAdmissionDeadlineNs", e->admissions.admitted.deadline);
    field(env, result, "firstRefusalNs", e->admissions.refused.time);
    field(env, result, "firstRefusalDeadlineNs", e->admissions.refused.deadline);
    unsigned slots = 0;
    if (!e->closed && e->ready) {
        for (unsigned i = 0; i < lane_count; i++) {
            for (unsigned j = 0; j < wire_slots; j++) {
                slots += e->lanes[i].send[j].used || e->lanes[i].receive[j].used || (j < lane_slots && e->lanes[i].pending[j].id);
            }
        }
    }
    field(env, result, "busySlots", slots);
    const struct session *s = (const void *)e;
    field(env, result, "watching", s->watch != NULL);
    field(env, result, "directWakes", s->direct_wakes);
    field(env, result, "hot", s->hot && uv_is_active((uv_handle_t *)s->hot));
    field(env, result, "commandGapNs", (double)s->command_gap);
    field(env, result, "replyTimeNs", (double)s->reply_time);
    return result;
}

// While the next completion is likely to come soon, an active idle handle makes the loop poll with a zero timeout.
// The thread then never sleeps, so that completion costs no wake. Waking a sleeping thread took 200 to 600 µs a
// crossing on the hosts on 2026-12-09, against about 20 µs between awake threads. The responder stays awake for 1.25
// times the average gap between commands, and a requester for 1.25 times the average time its recent replies took,
// at least default_tail_us. Neither stays awake once its average passes hot_limit_us: a fixed 5 ms tail spent half
// a core on calls 10 ms apart and saved nothing. A reply that outlasts its window settles through the completion
// notification, which wakes the sleeping loop.
enum { hot_limit_us = 5000 };

static uint64_t average(uint64_t current, uint64_t sample)
{
    if (sample > 4 * hot_limit_us * 1000ull) sample = 4 * hot_limit_us * 1000ull;
    return current ? (3 * current + sample) / 4 : sample;
}

static void reply_settled(struct session *s, uint64_t submitted)
{
    s->reply_time = average(s->reply_time, now() - submitted);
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
            reply_settled(s, request->submitted);
            if (status) {
                if (request->owned) release_read_buffer(env, request->bytes, request->buffer_hint);
                napi_reject_deferred(env, request->promise, error_value(env, status));
            } else {
                if (request->owned) e->owned_reads++;
                napi_value value = request->owned ? read_buffer(env, request->bytes, length, request->capacity, request->buffer_hint) : number(env, length);
                if (value) napi_resolve_deferred(env, request->promise, value);
                else napi_reject_deferred(env, request->promise, error_value(env, ENOMEM));
            }
            if (request->output) napi_delete_reference(env, request->output);
            if (request->sample) napi_delete_reference(env, request->sample);
            *request = (struct js_request){ 0 };
        }
    }
    return waiting;
}

static void command_arrived(struct session *s)
{
    uint64_t time = now();
    if (s->last_command) s->command_gap = average(s->command_gap, time - s->last_command);
    s->last_command = time;
    if (s->command_gap && s->command_gap < hot_limit_us * 1000ull) s->hot_until = time + s->command_gap * 5 / 4;
}

static uint64_t reply_window(const struct session *s)
{
    if (!s->reply_time) return hot_limit_us * 1000ull;
    if (s->reply_time >= hot_limit_us * 1000ull) return 0;
    uint64_t window = s->reply_time * 5 / 4;
    if (window < default_tail_us * 1000ull) window = default_tail_us * 1000ull;
    return window < hot_limit_us * 1000ull ? window : hot_limit_us * 1000ull;
}

static bool hot_wanted(const struct session *s)
{
    uint64_t time = now();
    if (time < s->hot_until) return true;
    for (unsigned lane = 0; lane < lane_count; lane++)
        for (unsigned slot = 0; slot < lane_slots; slot++)
            if (s->requests[lane][slot].promise && time < s->requests[lane][slot].hot_until) return true;
    return false;
}

static void hot_tick(uv_idle_t *idle)
{
    struct session *s = idle->data;
    bool want = hot_wanted(s);
    if (!want) uv_idle_stop(idle);
}

static void hot_start(napi_env env, struct session *s)
{
    if (!hot_wanted(s)) return;
    if (!s->hot) {
        uv_loop_t *loop;
        s->hot = calloc(1, sizeof(*s->hot));
        if (!s->hot || napi_get_uv_event_loop(env, &loop) != napi_ok || uv_idle_init(loop, s->hot)) { free(s->hot); s->hot = NULL; return; }
        s->hot->data = s;
        uv_unref((uv_handle_t *)s->hot);
    }
    uv_idle_start(s->hot, hot_tick);
}

static void drain_commands(napi_env env, struct session *s)
{
    if (!s->command) return;
    struct engine *e = &s->engine;
    napi_value handler, self;
    napi_get_reference_value(env, s->command, &handler);
    napi_get_undefined(env, &self);
    for (;;) {
        napi_value args[6], unused;
        pthread_mutex_lock(&e->lock);
        unsigned slot = wire_slots;
        const struct frame *frame = NULL;
        for (unsigned i = 0; i < wire_slots; i++) {
            if (!e->commands[i].arrived || e->commands[i].handed) continue;
            const struct frame *candidate = e->lanes[lane_small].receive[i].message;
            if (!frame || candidate->seq < frame->seq) {
                slot = i;
                frame = candidate;
            }
        }
        if (!frame || atomic_load(&e->stopping)) {
            pthread_mutex_unlock(&e->lock);
            return;
        }
        struct command_work *work = &e->commands[slot];
        napi_create_bigint_uint64(env, frame->id, &args[0]);
        args[1] = number(env, slot);
        args[2] = number(env, frame->op);
        args[3] = number(env, frame->scope);
        args[4] = number(env, frame->handle);
        napi_status copied = napi_create_buffer_copy(env, frame->length, frame + 1, NULL, &args[5]);
        work->handed = true;
        pthread_mutex_unlock(&e->lock);
        command_arrived(s);
        hot_start(env, s);
        if (copied != napi_ok || napi_call_function(env, self, handler, 6, args, &unused) != napi_ok) {
            link_stop(e);
            return;
        }
    }
}

static void drain_retirements(napi_env env, struct session *s)
{
    struct retirement **next = &s->retirements;
    while (*next) {
        struct retirement *current = *next;
        struct native_mount *mount = current->id ? NULL : link_mount(&s->engine, current->scope);
        struct handle *handle = current->id ? link_handle(&s->engine, current->scope, current->id) : NULL;
        if ((handle && handle->fd >= 0) || (mount && mount->root >= 0)) {
            next = &current->next;
            continue;
        }
        napi_value value;
        napi_get_undefined(env, &value);
        napi_resolve_deferred(env, current->done, value);
        *next = current->next;
        free(current);
    }
}

static void signal_js(napi_env env, napi_value callback, void *context, void *data);

static void free_handle(uv_handle_t *handle) { free(handle); }

static void free_watch(uv_handle_t *handle)
{
    struct completion_watch *watch = (struct completion_watch *)handle;
    close(watch->fd);
    free(watch);
}

static void stop_watch(struct session *s)
{
    if (!s->watch) return;
    uv_poll_stop(&s->watch->poll);
    s->watch->poll.data = NULL;
    uv_close((uv_handle_t *)&s->watch->poll, free_watch);
    s->watch = NULL;
}

// Runs the delivery that the threadsafe function would run, inside a callback scope so promise reactions and
// exceptions behave as they do there.
static void deliver(struct session *s)
{
    napi_env env = s->env;
    napi_handle_scope handles;
    napi_value resource;
    napi_callback_scope callback;
    if (napi_open_handle_scope(env, &handles) != napi_ok) return;
    napi_create_object(env, &resource);
    if (napi_open_callback_scope(env, resource, s->async, &callback) == napi_ok) {
        signal_js(env, NULL, s, NULL);
        bool pending = false;
        napi_is_exception_pending(env, &pending);
        if (pending) {
            napi_value error;
            napi_get_and_clear_last_exception(env, &error);
            napi_fatal_exception(env, error);
        }
        napi_close_callback_scope(env, callback);
    }
    napi_close_handle_scope(env, handles);
}

static void completion_ready(uv_poll_t *poll, int status, int events)
{
    (void)events;
    struct session *s = poll->data;
    if (!s) return;
    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    bool live = status == 0 && e->ready && !atomic_load(&e->stopping);
    if (live) link_completion_ready(e, lane_small);
    pthread_mutex_unlock(&e->lock);
    if (live) s->direct_wakes++;
    if (!live) {
        stop_watch(s);
        return;
    }
    deliver(s);
}

// The caller holds the engine lock.
static void start_watch(napi_env env, struct session *s)
{
    if (s->watch) return;
    int source = link_completion_fd(&s->engine, lane_small);
    if (source < 0) return;
    struct completion_watch *watch = calloc(1, sizeof(*watch));
    uv_loop_t *loop;
    if (!watch) return;
    watch->fd = fcntl(source, F_DUPFD_CLOEXEC, 0);
    if (watch->fd < 0 || napi_get_uv_event_loop(env, &loop) != napi_ok || uv_poll_init(loop, &watch->poll, watch->fd)) {
        if (watch->fd >= 0) close(watch->fd);
        free(watch);
        return;
    }
    watch->poll.data = s;
    if (uv_poll_start(&watch->poll, UV_READABLE, completion_ready)) {
        uv_close((uv_handle_t *)&watch->poll, free_watch);
        return;
    }
    s->watch = watch;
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
            start_watch(env, s);
            napi_resolve_deferred(env, s->ready, statistics(env, e));
        } else {
            napi_reject_deferred(env, s->ready, error_value(env, e->failure ? e->failure : ECANCELED));
        }
        s->ready = NULL;
    }
    drain_requests(env, s, false);
    drain_retirements(env, s);
    bool closed = e->closed && s->closed;
    if (closed) {
        stop_watch(s);
        if (s->hot) { uv_idle_stop(s->hot); uv_close((uv_handle_t *)s->hot, free_handle); s->hot = NULL; }
        napi_resolve_deferred(env, s->closed, statistics(env, e));
        s->closed = NULL;
    }
    pthread_mutex_unlock(&e->lock);
    if (closed) {
        napi_async_destroy(env, s->async);
        if (s->command) napi_delete_reference(env, s->command);
        s->command = NULL;
        if (s->started) pthread_join(e->thread, NULL);
        s->started = false;
        napi_release_threadsafe_function(s->signal_js, napi_tsfn_release);
        napi_delete_reference(env, s->owner);
    } else {
        drain_commands(env, s);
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

static napi_value submit(napi_env env, struct session *s, struct frame request, const void *input, unsigned spin,
    struct js_request pending, napi_value output, napi_value sample)
{
    struct engine *e = &s->engine;
    unsigned lane = request.requested > small_bytes ? lane_bulk : lane_small, slot;
    pthread_mutex_lock(&e->lock);
    int status = link_post(e, lane, request, input, pending.owned ? pending.bytes : NULL, &slot);
    pthread_mutex_unlock(&e->lock);
    if (status) {
        if (pending.owned) release_read_buffer(env, pending.bytes, pending.buffer_hint);
        return throw_error(env, status);
    }
    const uint64_t submitted = now();
    uint64_t until = submitted + spin * 1000;
    int length;
    while (spin && now() < until) {
        if (pthread_mutex_trylock(&e->lock)) continue;
        link_poll_locked(e);
        status = link_take(e, lane, slot, pending.bytes, pending.timings, true, &length);
        pthread_mutex_unlock(&e->lock);
        if (status != EINPROGRESS) {
            reply_settled(s, submitted);
            if (status) {
                if (pending.owned) release_read_buffer(env, pending.bytes, pending.buffer_hint);
                return throw_error(env, status);
            }
            if (pending.owned) {
                e->owned_reads++;
                napi_value result = read_buffer(env, pending.bytes, length, pending.capacity, pending.buffer_hint);
                return result ? result : throw_error(env, ENOMEM);
            }
            return number(env, length);
        }
    }

    struct js_request *wait = &s->requests[lane][slot];
    *wait = pending;
    wait->submitted = submitted;
    wait->hot_until = submitted + reply_window(s);
    napi_value promise;
    napi_create_promise(env, &wait->promise, &promise);
    if (output) napi_create_reference(env, output, 1, &wait->output);
    if (sample) napi_create_reference(env, sample, 1, &wait->sample);
    pthread_mutex_lock(&e->lock);
    struct pending *pending_slot = &e->lanes[lane].pending[slot];
    pending_slot->waiting = true;
    bool completed = pending_slot->received || atomic_load(&e->stopping);
    pthread_mutex_unlock(&e->lock);
    if (completed) notify(e);
    hot_start(env, s);
    return promise;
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
    size_t capacity = bytes;
    if (owned) {
        if ((op != op_read && op != op_echo) || bytes < 1 || bytes > bulk_bytes) return throw_error(env, EINVAL);
        output = get_read_buffer(bytes);
        if (!output) return throw_error(env, ENOMEM);
        if (bytes == bulk_bytes) capacity = bulk_bytes;
    } else if (napi_get_buffer_info(env, args[6], &output, &output_size) != napi_ok || output_size < bytes) {
        return throw_error(env, EINVAL);
    }
    struct frame request = { .op = op, .scope = scope, .handle = handle, .offset = offset, .requested = bytes,
        .length = op == op_write ? bytes : 0 };
    void *buffer_hint = NULL;
    if (owned) {
        buffer_hint = malloc(sizeof(size_t));
        if (!buffer_hint) { free(output); return throw_error(env, ENOMEM); }
        *(size_t *)buffer_hint = capacity;
    }
    struct js_request pending = { .bytes = output, .buffer_hint = buffer_hint, .capacity = capacity, .timings = sample, .owned = owned };
    return submit(env, s, request, output, spin, pending, owned ? NULL : args[6], args[7]);
}

static napi_value command(napi_env env, napi_callback_info info)
{
    napi_value args[5];
    struct session *s = session(env, info, 5, args);
    if (!s) return NULL;
    uint32_t op, scope, ticket;
    size_t length, capacity;
    void *input, *output;
    if (!integer(env, args[0], op_filesystem, op_filesystem_page_release, &op) ||
        (op != op_filesystem && op != op_path && op != op_application && op != op_filesystem_page_release) ||
        !integer(env, args[1], 1, UINT32_MAX, &scope) || !integer(env, args[2], 0, UINT32_MAX, &ticket) ||
        napi_get_buffer_info(env, args[3], &input, &length) != napi_ok || length > small_bytes || (!!ticket != !length) ||
        (op == op_application && ticket > 1) ||
        (op == op_filesystem_page_release && !ticket) ||
        napi_get_buffer_info(env, args[4], &output, &capacity) != napi_ok) return throw_error(env, EINVAL);
    const unsigned requested = op == op_filesystem_page_release ? 0 : small_bytes;
    if (capacity < requested) return throw_error(env, EINVAL);
    struct frame request = { .op = op, .scope = scope, .handle = ticket, .requested = requested, .length = length };
    return submit(env, s, request, input, 0, (struct js_request){ .bytes = output }, args[4], NULL);
}

static napi_value on_command(napi_env env, napi_callback_info info)
{
    napi_value args[1], value;
    struct session *s = session(env, info, 1, args);
    if (!s) return NULL;
    napi_valuetype kind;
    if (s->command || atomic_load(&s->engine.stopping) ||
        napi_typeof(env, args[0], &kind) != napi_ok || kind != napi_function) return throw_error(env, EINVAL);
    if (napi_create_reference(env, args[0], 1, &s->command) != napi_ok) return throw_error(env, ENOMEM);
    pthread_mutex_lock(&s->engine.lock);
    // The other endpoint can send as soon as verbs connects, before Node delivers our ready event.
    s->engine.notify(&s->engine);
    pthread_mutex_unlock(&s->engine.lock);
    napi_get_undefined(env, &value);
    return value;
}

static napi_value reply_command(napi_env env, napi_callback_info info)
{
    napi_value args[4], value;
    struct session *s = session(env, info, 4, args);
    if (!s) return NULL;
    uint64_t id;
    uint32_t slot, error;
    void *input;
    size_t length;
    if (!uint64(env, args[0], &id) || !integer(env, args[1], 0, wire_slots - 1, &slot) ||
        napi_get_buffer_info(env, args[2], &input, &length) != napi_ok || length > small_bytes ||
        !integer(env, args[3], 0, UINT32_MAX, &error) || (error && length)) return throw_error(env, EINVAL);
    pthread_mutex_lock(&s->engine.lock);
    int result = link_command_reply(&s->engine, slot, id, input, length, error);
    pthread_mutex_unlock(&s->engine.lock);
    if (result) return throw_error(env, result);
    napi_get_undefined(env, &value);
    return value;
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
    napi_value args[7], self;
    size_t argc = 7;
    struct session *s = NULL;
    napi_get_cb_info(env, info, &argc, args, &self, NULL);
    if (napi_unwrap(env, self, (void **)&s) != napi_ok || !s) return throw_error(env, EINVAL);
    uint32_t id, scope, fd;
    uint64_t expires;
    bool writable, gate, reserved = false;
    if (argc < 6 || (argc == 7 && (napi_get_value_bool(env, args[6], &reserved) != napi_ok || !reserved)) ||
        !integer(env, args[0], 1, UINT32_MAX, &id) ||
        !integer(env, args[1], 1, UINT32_MAX, &scope) ||
        !integer(env, args[2], 0, INT32_MAX, &fd) ||
        napi_get_value_bool(env, args[3], &writable) != napi_ok || !uint64(env, args[4], &expires) ||
        napi_get_value_bool(env, args[5], &gate) != napi_ok) {
        return throw_error(env, EINVAL);
    }
    struct stat stat;
    if (fstat(fd, &stat)) return throw_error(env, errno);
    if (!S_ISREG(stat.st_mode)) return throw_error(env, EINVAL);
    if (!reserved && !link_reserve_file()) return throw_error(env, EMFILE);
    int copy = fcntl(fd, F_DUPFD_CLOEXEC, 0);
    if (copy < 0) {
        int error = errno;
        if (!reserved) link_release_file();
        return throw_error(env, error);
    }
    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    int error = link_register(e, scope, &id, copy, writable, (fcntl(copy, F_GETFL) & O_APPEND) != 0, expires, gate);
    pthread_mutex_unlock(&e->lock);
    if (error) {
        close(copy);
        if (!reserved) link_release_file();
        return throw_error(env, error);
    }
    return number(env, id);
}

static napi_value bind_mount(napi_env env, napi_callback_info info)
{
    napi_value args[6], result;
    struct session *s = session(env, info, 6, args);
    if (!s) return NULL;
    uint32_t scope, fd;
    bool writable;
    uint64_t deadline, owners;
    char path[peer_path_max + 1];
    size_t length;
    if (!integer(env, args[0], 1, UINT32_MAX, &scope) || !integer(env, args[1], 0, INT32_MAX, &fd) ||
        napi_get_value_string_utf8(env, args[2], path, sizeof(path), &length) != napi_ok || path[0] != '/' ||
        !length || length >= peer_path_max || napi_get_value_bool(env, args[3], &writable) != napi_ok ||
        !uint64(env, args[4], &deadline) || !uint64(env, args[5], &owners)) return throw_error(env, EINVAL);
    int root = path_openat(fd, ".", O_PATH | O_DIRECTORY | O_NOFOLLOW);
    if (root < 0) return throw_error(env, errno);
    struct stat stat;
    if (fstat(root, &stat)) { int error = errno; close(root); return throw_error(env, error); }
    char *copy = strdup(path);
    if (!copy) { close(root); return throw_error(env, ENOMEM); }

    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    int error = atomic_load(&e->stopping) ? ENOTCONN : link_mount(e, scope) ? EEXIST : EMFILE;
    if (error == EMFILE) {
        for (unsigned i = 0; i < max_mounts; i++) {
            struct native_mount *mount = &e->mounts[i];
            if (mount->scope && mount->root >= 0) continue;
            *mount = (struct native_mount){ .scope = scope, .root = root, .path = copy, .device = stat.st_dev,
                .inode = stat.st_ino, .deadline = deadline, .writable = writable, .lock_owner = peer_locks_new_owner(),
                .owners = owners };
            if (e->ready) link_wake(e);
            error = 0;
            break;
        }
    }
    pthread_mutex_unlock(&e->lock);
    if (error) { close(root); free(copy); return throw_error(env, error); }
    napi_get_undefined(env, &result);
    return result;
}

static napi_value renew_mount(napi_env env, napi_callback_info info)
{
    napi_value args[2], result;
    struct session *s = session(env, info, 2, args);
    if (!s) return NULL;
    uint32_t scope;
    uint64_t deadline;
    if (!integer(env, args[0], 1, UINT32_MAX, &scope) || !uint64(env, args[1], &deadline)) return throw_error(env, EINVAL);
    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    struct native_mount *mount = link_mount(e, scope);
    const uint64_t time = now();
    if (mount && mount->root >= 0 && time < mount->deadline && !mount->retiring) {
        link_mount_deadline(e, mount, deadline ? deadline : time);
    }
    pthread_mutex_unlock(&e->lock);
    napi_get_undefined(env, &result);
    return result;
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
    struct handle *handle = link_handle_by_id(e, id);
    const uint64_t time = now();
    bool current = handle && time < link_handle_deadline(handle);
    if (current) link_handle_expire(e, handle, expires ? expires : time);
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
    bool writable = acquire && !status && link_handle(e, scope, id)->writable;
    pthread_mutex_unlock(&e->lock);
    if (status) return throw_error(env, status);
    napi_value result;
    if (acquire) {
        napi_create_object(env, &result);
        field(env, result, "fd", fd);
        napi_value value;
        napi_get_boolean(env, writable, &value);
        napi_set_named_property(env, result, "writable", value);
    } else napi_get_undefined(env, &result);
    return result;
}

static napi_value retire_scope(napi_env env, napi_callback_info info, bool whole_mount)
{
    napi_value args[2];
    struct session *s = session(env, info, whole_mount ? 1 : 2, args);
    if (!s) return NULL;
    uint32_t scope, id = 0;
    if (!integer(env, args[0], 1, UINT32_MAX, &scope) || (!whole_mount && !integer(env, args[1], 1, UINT32_MAX, &id))) {
        return throw_error(env, EINVAL);
    }
    struct retirement *pending = malloc(sizeof(*pending));
    if (!pending) return throw_error(env, ENOMEM);
    napi_value result;
    if (napi_create_promise(env, &pending->done, &result) != napi_ok) {
        free(pending);
        return throw_error(env, ENOMEM);
    }
    struct engine *e = &s->engine;
    pthread_mutex_lock(&e->lock);
    struct native_mount *mount = whole_mount ? link_mount(e, scope) : NULL;
    struct handle *handle = whole_mount ? NULL : link_handle(e, scope, id);
    if ((handle && handle->fd >= 0) || (mount && mount->root >= 0)) {
        pending->scope = scope;
        pending->id = id;
        pending->next = s->retirements;
        s->retirements = pending;
        const uint64_t time = now();
        if (mount) {
            mount->retiring = true;
            if (time < mount->deadline) link_mount_deadline(e, mount, time);
        } else {
            handle->notify_retirement = true;
            if (time < link_handle_deadline(handle)) link_handle_expire(e, handle, time);
        }
        link_wake(e);
    } else {
        napi_value value;
        napi_get_undefined(env, &value);
        napi_resolve_deferred(env, pending->done, value);
        free(pending);
    }
    pthread_mutex_unlock(&e->lock);
    return result;
}

static napi_value retire(napi_env env, napi_callback_info info) { return retire_scope(env, info, false); }
static napi_value retire_mount(napi_env env, napi_callback_info info) { return retire_scope(env, info, true); }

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
    while (s->retirements) {
        struct retirement *current = s->retirements;
        s->retirements = current->next;
        free(current);
    }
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
    size_t argc = 7;
    napi_value args[7];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    struct sockaddr_in local = { 0 }, remote = { 0 };
    uint32_t port, admitted, tail_us = default_tail_us;
    enum poll_policy policy = poll_fixed_tail;
    void *key;
    size_t key_size;
    if (argc < 5 || argc > 6 || !address(env, args[0], &local) || !address(env, args[1], &remote) ||
        !integer(env, args[2], 0, UINT16_MAX, &port) ||
        napi_get_buffer_info(env, args[3], &key, &key_size) != napi_ok || key_size != key_bytes ||
        !integer(env, args[4], 0, UINT32_MAX, &admitted) ||
        (argc == 6 && (port || !poll_policy(env, args[5], &policy, &tail_us)))) return throw_error(env, EINVAL);
    struct session *s = calloc(1, sizeof(*s));
    if (!s) return throw_error(env, ENOMEM);
    struct engine *e = &s->engine;
    e->local = local;
    e->remote = remote;
    e->remote.sin_port = htons(port);
    e->server = !port;
    e->admitted = admitted;
    e->poll_policy = policy;
    e->tail_ns = policy == poll_open_handles ? 0 : tail_us * 1000;
    e->notify = notify;
    memcpy(e->key, key, sizeof(e->key));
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
    s->env = env;
    napi_status created = napi_create_threadsafe_function(env, NULL, NULL, name, 1, 1, NULL, NULL, s, signal_js, &s->signal_js);
    if (created == napi_ok && napi_async_init(env, NULL, name, &s->async) != napi_ok) {
        napi_release_threadsafe_function(s->signal_js, napi_tsfn_abort);
        created = napi_generic_failure;
    }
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
        { .utf8name = "command", .method = command },
        { .utf8name = "onCommand", .method = on_command },
        { .utf8name = "replyCommand", .method = reply_command },
        { .utf8name = "spin", .method = spin_batch },
        { .utf8name = "register", .method = register_handle },
        { .utf8name = "bindMount", .method = bind_mount },
        { .utf8name = "renewMount", .method = renew_mount },
        { .utf8name = "renew", .method = renew },
        { .utf8name = "metadata", .method = metadata },
        { .utf8name = "retire", .method = retire },
        { .utf8name = "retireMount", .method = retire_mount },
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

/* TLS-only and native mounts use the same lock table when served by this provider. */
static napi_value new_lock_owner(napi_env env, napi_callback_info info)
{
    (void)info;
    napi_value result;
    napi_create_bigint_uint64(env, peer_locks_new_owner(), &result);
    return result;
}

static napi_value file_lock(napi_env env, napi_callback_info info)
{
    napi_value args[5], result;
    size_t argc = 5, length;
    void *body;
    uint64_t owner, device, inode;
    bool writable;
    struct path_command command = { 0 };
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (argc != 5 || !uint64(env, args[0], &owner) || !owner ||
        !uint64(env, args[1], &device) || !uint64(env, args[2], &inode) ||
        napi_get_value_bool(env, args[3], &writable) != napi_ok ||
        napi_get_buffer_info(env, args[4], &body, &length) != napi_ok ||
        path_command(body, length, &command) ||
        (command.operation != path_lock && command.operation != path_get_lock &&
            command.operation != path_claim_mapping)) return throw_error(env, EINVAL);
    napi_create_object(env, &result);
    if (command.operation == path_claim_mapping) {
        if (!writable) return throw_error(env, EBADF);
        const enum peer_locks_outcome status = peer_locks_claim_mapping(owner, command.handle, device, inode, command.cache);
        if (status == peer_locks_no_memory) return throw_error(env, ENOMEM);
        field(env, result, "status", status);
    } else if (command.operation == path_lock) {
        const enum peer_locks_outcome status = peer_locks_apply(owner, command.handle, device, inode, &command.lock);
        if (status == peer_locks_no_memory) return throw_error(env, ENOMEM);
        field(env, result, "status", status);
    } else {
        struct lock_answer answer;
        peer_locks_query(owner, device, inode, &command.lock, &answer);
        field(env, result, "type", answer.type);
        field(env, result, "start", answer.start);
        field(env, result, "length", answer.length);
        field(env, result, "procId", answer.proc_id);
        napi_value client_id;
        napi_create_string_utf8(env, "", 0, &client_id);
        napi_set_named_property(env, result, "clientId", client_id);
    }
    return result;
}

static napi_value file_descriptor_limit(napi_env env, napi_callback_info info)
{
    (void)info;
    uint64_t limit = link_file_limit();
    napi_value value;
    napi_create_double(env, limit == UINT64_MAX ? INFINITY : (double)limit, &value);
    return value;
}

static napi_value reserve_file_descriptor(napi_env env, napi_callback_info info)
{
    (void)info;
    napi_value value;
    napi_get_boolean(env, link_reserve_file(), &value);
    return value;
}

static napi_value release_file_descriptor(napi_env env, napi_callback_info info)
{
    (void)info;
    link_release_file();
    napi_value value;
    napi_get_undefined(env, &value);
    return value;
}

static napi_value release_file_locks(napi_env env, napi_callback_info info)
{
    napi_value args[2], result;
    size_t argc = 2;
    uint64_t owner;
    uint32_t handle;
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (argc != 2 || !uint64(env, args[0], &owner) || !owner ||
        !integer(env, args[1], 1, UINT32_MAX, &handle)) return throw_error(env, EINVAL);
    peer_locks_release_handle(owner, handle);
    napi_get_undefined(env, &result);
    return result;
}

static napi_value new_file_owners(napi_env env, napi_callback_info info)
{
    (void)info;
    const uint64_t table = peer_owners_new();
    if (!table) return throw_error(env, ENOMEM);
    napi_value result;
    napi_create_bigint_uint64(env, table, &result);
    return result;
}

/* Read a table, then a device and inode when the call names a file, its birth time when the call records it, then a uid and
 * gid when it names an owner. */
static bool owner_arguments(napi_env env, napi_callback_info info, uint64_t *table, uint64_t *file, struct file_owner *owner)
{
    napi_value args[6];
    size_t argc = 6, at = 1;
    const size_t named = file ? owner ? 3 : 2 : 0, expected = 1 + named + (owner ? 2 : 0);
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (argc != expected || !uint64(env, args[0], table) || !*table) return false;
    for (size_t i = 0; i < named; i++) if (!uint64(env, args[at++], &file[i])) return false;
    return !owner || (integer(env, args[at], 0, UINT32_MAX, &owner->uid) && integer(env, args[at + 1], 0, UINT32_MAX, &owner->gid));
}

static napi_value set_default_file_owner(napi_env env, napi_callback_info info)
{
    uint64_t table;
    struct file_owner owner;
    if (!owner_arguments(env, info, &table, NULL, &owner)) return throw_error(env, EINVAL);
    peer_owners_default(table, owner);
    return NULL;
}

static napi_value set_file_owner(napi_env env, napi_callback_info info)
{
    uint64_t table, file[3];
    struct file_owner owner;
    if (!owner_arguments(env, info, &table, file, &owner)) return throw_error(env, EINVAL);
    if (!peer_owners_set(table, file[0], file[1], file[2], owner)) return throw_error(env, ENOMEM);
    return NULL;
}

static napi_value remove_file_owner(napi_env env, napi_callback_info info)
{
    uint64_t table, file[2];
    if (!owner_arguments(env, info, &table, file, NULL)) return throw_error(env, EINVAL);
    peer_owners_remove(table, file[0], file[1]);
    return NULL;
}

/* beginFileCreation(table, since) and endFileCreation(table, creation). */
static bool two_numbers(napi_env env, napi_callback_info info, uint64_t *table, uint64_t *value)
{
    napi_value args[2];
    size_t argc = 2;
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    return argc == 2 && uint64(env, args[0], table) && *table && uint64(env, args[1], value);
}

static napi_value begin_file_creation(napi_env env, napi_callback_info info)
{
    uint64_t table, since;
    if (!two_numbers(env, info, &table, &since)) return throw_error(env, EINVAL);
    const uint64_t creation = peer_owners_begin(table, since);
    if (!creation) return throw_error(env, ENOMEM);
    napi_value result;
    napi_create_bigint_uint64(env, creation, &result);
    return result;
}

static napi_value end_file_creation(napi_env env, napi_callback_info info)
{
    uint64_t table, creation;
    if (!two_numbers(env, info, &table, &creation)) return throw_error(env, EINVAL);
    peer_owners_end(table, creation);
    return NULL;
}

static napi_value release_file_owners(napi_env env, napi_callback_info info)
{
    uint64_t table;
    if (!owner_arguments(env, info, &table, NULL, NULL)) return throw_error(env, EINVAL);
    peer_owners_release(table);
    return NULL;
}

NAPI_MODULE_INIT()
{
    if (ibv_fork_init()) return throw_error(env, errno);
    const napi_property_descriptor methods[] = {
        { .utf8name = "start", .method = start },
        { .utf8name = "now", .method = clock_now },
        { .utf8name = "newLockOwner", .method = new_lock_owner },
        { .utf8name = "fileLock", .method = file_lock },
        { .utf8name = "releaseFileLocks", .method = release_file_locks },
        { .utf8name = "newFileOwners", .method = new_file_owners },
        { .utf8name = "setDefaultFileOwner", .method = set_default_file_owner },
        { .utf8name = "setFileOwner", .method = set_file_owner },
        { .utf8name = "removeFileOwner", .method = remove_file_owner },
        { .utf8name = "beginFileCreation", .method = begin_file_creation },
        { .utf8name = "endFileCreation", .method = end_file_creation },
        { .utf8name = "releaseFileOwners", .method = release_file_owners },
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    napi_value descriptors;
    napi_create_object(env, &descriptors);
    const napi_property_descriptor descriptor_methods[] = {
        { .utf8name = "fileDescriptorLimit", .method = file_descriptor_limit },
        { .utf8name = "reserveFileDescriptor", .method = reserve_file_descriptor },
        { .utf8name = "releaseFileDescriptor", .method = release_file_descriptor },
    };
    napi_define_properties(env, descriptors, sizeof(descriptor_methods) / sizeof(descriptor_methods[0]), descriptor_methods);
    napi_set_named_property(env, exports, "fileDescriptors", descriptors);
    field(env, exports, "laneBytes", link_lane_bytes());
    return exports;
}
