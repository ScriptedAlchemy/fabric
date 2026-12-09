#pragma once
#include "../../packages/contract/native/peer-frame.h"

enum lane_class { lane_small, lane_bulk, lane_count };

enum {
    lane_slots = 8,
    wire_slots = 2 * lane_slots,
    max_handles = 1024,
    key_bytes = 32,
    default_tail_us = 200,
    max_tail_us = 20000,
    floor_mib = 20 * 1024
};

/* A reply returns one credit after its receive slot has been reposted. */
struct timings {
    uint64_t post_ns, exchange_ns, service_ns, read_ns, verify_ns, completion_ns, copy_ns;
    uint64_t requester_wakes, spin_hit, remote_verify_ns, taken_at_ns;
};
