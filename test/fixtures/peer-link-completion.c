// Build the real addon over a stand-in transport. Its only completion source is an eventfd, so no progress
// thread can take an event first or deliver a reply through the threadsafe function. Only the test advances time.
#define _GNU_SOURCE
#include "../../native/peer-link/engine.h"
#include <assert.h>
#include <node_api.h>
#include <string.h>
#include <sys/eventfd.h>
#include <unistd.h>

static uint64_t time_ns = 1000000000;
static struct { struct frame frame; uint8_t body[small_bytes]; } command_frame;

int __wrap_clock_gettime(clockid_t clock, struct timespec *ts)
{
    assert(clock == CLOCK_MONOTONIC);
    ts->tv_sec = time_ns / 1000000000;
    ts->tv_nsec = time_ns % 1000000000;
    return 0;
}

// The progress thread signals setup and teardown, but never handles traffic.
void *__wrap_link_progress(void *opaque)
{
    struct engine *e = opaque;
    pthread_mutex_lock(&e->lock);
    e->ready = true;
    e->notify(e);
    pthread_mutex_unlock(&e->lock);
    return NULL;
}

void __wrap_link_stop(struct engine *e)
{
    atomic_store(&e->stopping, true);
    e->closed = true;
    e->notify(e);
}

int __wrap_link_post(struct engine *e, unsigned lane, struct frame call, const void *input, void *destination, unsigned *slot)
{
    assert(lane == lane_small && call.op == op_application && !destination);
    *slot = 0;
    e->lanes[lane_small].pending[0] = (struct pending){ .id = 1 };
    (void)input;
    return 0;
}

int __wrap_link_take(struct engine *e, unsigned lane, unsigned slot, void *bytes, struct timings *timings, bool spin, int *length)
{
    assert(lane == lane_small && slot == 0 && !timings && !spin);
    if (atomic_load(&e->stopping)) return ENOTCONN;
    if (!e->lanes[lane_small].pending[0].received) return EINPROGRESS;
    memcpy(bytes, "reply", 5);
    *length = 5;
    return 0;
}

int __wrap_link_completion_fd(struct engine *e, unsigned lane)
{
    assert(lane == lane_small);
    return e->signal;
}

void __wrap_link_completion_ready(struct engine *e, unsigned lane)
{
    assert(lane == lane_small);
    uint64_t marker;
    assert(read(e->signal, &marker, sizeof(marker)) == sizeof(marker));
    if (marker == 1) {
        e->lanes[lane_small].pending[0].received = true;
    } else {
        assert(marker == 2);
        e->commands[0] = (struct command_work){ .arrived = time_ns };
        e->lanes[lane_small].receive[0].message = &command_frame.frame;
    }
}

static napi_value advance(napi_env env, napi_callback_info info)
{
    napi_value arg;
    size_t argc = 1;
    uint32_t amount;
    assert(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) == napi_ok && argc == 1);
    assert(napi_get_value_uint32(env, arg, &amount) == napi_ok);
    time_ns += amount;
    return NULL;
}

static napi_value complete(napi_env env, napi_callback_info info)
{
    napi_value args[2];
    size_t argc = 2;
    struct engine *e;
    uint32_t kind;
    assert(napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc == 2);
    assert(napi_unwrap(env, args[0], (void **)&e) == napi_ok && e);
    assert(napi_get_value_uint32(env, args[1], &kind) == napi_ok && (kind == 1 || kind == 2));
    uint64_t marker = kind;
    assert(write(e->signal, &marker, sizeof(marker)) == sizeof(marker));
    return NULL;
}

// Keep the addon source unmodified; call its initializer, then add the fixture controls.
#define napi_register_module_v1 real_addon_init
#define node_api_module_get_api_version_v1 real_addon_version
#include "../../native/peer-link/addon.c"
#undef napi_register_module_v1
#undef node_api_module_get_api_version_v1

NAPI_MODULE_INIT()
{
    real_addon_init(env, exports);
    command_frame.frame = (struct frame){ .id = 7, .op = op_application, .length = 7 };
    memcpy(command_frame.body, "command", 7);
    const napi_property_descriptor methods[] = {
        { .utf8name = "advance", .method = advance },
        { .utf8name = "complete", .method = complete },
    };
    assert(napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods) == napi_ok);
    return exports;
}
