#pragma once
#include <stddef.h>
#include <stdint.h>

enum lane_class { lane_small, lane_bulk, lane_count };

enum {
    lane_slots = 8,
    small_bytes = 64 * 1024,
    bulk_bytes = 1024 * 1024,
    max_handles = 16,
    key_bytes = 32,
    default_tail_us = 200,
    max_tail_us = 20000,
    floor_mib = 20 * 1024
};

enum operation { op_read = 1, op_echo, op_close, op_truncate };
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

_Static_assert(sizeof(struct frame) == 88, "peer link frame size");
_Static_assert(offsetof(struct frame, tag) == 72, "peer link authenticated header size");

/* A reply returns one credit after its receive slot has been reposted. */
struct timings {
    uint64_t post_ns, exchange_ns, service_ns, read_ns, verify_ns, completion_ns, copy_ns;
    uint64_t requester_wakes, spin_hit, remote_verify_ns;
};
