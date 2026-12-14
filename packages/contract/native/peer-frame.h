#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error Peer frames require a little-endian native build
#endif

enum { small_bytes = 64 * 1024, bulk_bytes = 1024 * 1024 };
enum operation { op_read = 1, op_echo, op_close, op_truncate, op_write,
    op_mount = 16, op_filesystem, op_unmount, op_reset, op_path, op_application, op_artifact_open, op_artifact_close, op_job, op_job_event,
    op_filesystem_page_release = 26, op_span_link = 27 };
enum path_operation { path_getattr = 1, path_file_getattr, path_open, path_close, path_readdir, path_walk, path_lock, path_get_lock, path_claim_mapping };
enum direction { call = 0, reply = 1 };

struct frame {
    uint64_t seq;
    uint64_t id;
    uint64_t offset;
    uint64_t service_ns;
    uint64_t read_ns;
    uint64_t verify_ns;
    uint32_t scope;
    uint32_t handle;
    uint32_t length;
    uint32_t requested;
    uint32_t error;
    uint8_t op, direction;
    uint8_t reserved[2];
    uint8_t tag[16];
};

_Static_assert(sizeof(struct frame) == 88, "peer frame header size");
_Static_assert(offsetof(struct frame, tag) == 72, "peer frame tag offset");

static inline bool valid_frame_header(const struct frame *frame)
{
    return frame->seq && frame->id && frame->offset <= INT64_MAX && frame->length <= bulk_bytes &&
        frame->requested <= bulk_bytes && ((frame->op >= op_read && frame->op <= op_write) ||
            (frame->op >= op_mount && frame->op <= op_span_link)) &&
        (frame->op != op_filesystem_page_release ||
            (frame->scope && frame->handle && !frame->offset && !frame->requested && !frame->length)) &&
        frame->direction <= reply && !frame->reserved[0] && !frame->reserved[1];
}
