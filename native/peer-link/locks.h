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

uint64_t peer_locks_new_owner(void);
/* Returns 0 when granted, 1 when conflicting, or 2 when out of memory. */
int peer_locks_apply(uint64_t owner, uint32_t handle_id, dev_t device, ino_t inode, const struct path_lock *request);
void peer_locks_query(uint64_t owner, dev_t device, ino_t inode, const struct path_lock *request, struct lock_answer *answer);
/* A zero handle releases all locks owned by the mount. */
void peer_locks_release_handle(uint64_t owner, uint32_t handle_id);
