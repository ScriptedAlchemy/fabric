#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

struct path_lock {
    uint8_t type;
    bool block;
    uint64_t start;
    uint64_t length;
    uint32_t proc_id;
};

struct lock_answer {
    uint8_t type;
    uint64_t start;
    uint64_t length;
    uint32_t proc_id;
};

enum peer_locks_outcome {
    peer_locks_granted = 0,
    peer_locks_conflict = 1,
    peer_locks_no_memory = 2,
};

uint64_t peer_locks_new_owner(void);
enum peer_locks_outcome peer_locks_apply(uint64_t owner, uint32_t handle_id, dev_t device, ino_t inode,
    const struct path_lock *request);
void peer_locks_query(uint64_t owner, dev_t device, ino_t inode, const struct path_lock *request, struct lock_answer *answer);
enum peer_locks_outcome peer_locks_claim_mapping(uint64_t owner, uint32_t handle_id, dev_t device, ino_t inode,
    uint32_t cache);
void peer_locks_release_handle(uint64_t owner, uint32_t handle_id);
void peer_locks_release_mount_ranges(uint64_t owner);
