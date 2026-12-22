#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <sys/types.h>
#include <time.h>

/* The owners that guests gave one export's files. JavaScript changes a table; the engine reads it for attributes. */
struct file_owner { uint32_t uid, gid; };

/* 0 without memory. */
uint64_t peer_owners_new(void);
/* `birth` is when the inode was created, in nanoseconds, or 0. A record does not apply to a file born after it was made:
 * the inode number has been used again. */
bool peer_owners_find(uint64_t table, dev_t device, ino_t inode, uint64_t birth, struct file_owner *owner);
void peer_owners_default(uint64_t table, struct file_owner owner);
/* False without memory. */
bool peer_owners_set(uint64_t table, dev_t device, ino_t inode, uint64_t birth, struct file_owner owner);
void peer_owners_remove(uint64_t table, dev_t device, ino_t inode);
/* A guest is creating a file whose owner is not the usual one. 0 without memory. */
uint64_t peer_owners_begin(uint64_t table, uint64_t since);
void peer_owners_end(uint64_t table, uint64_t creation);
/* Wait for the creations in progress that could have made this file, if it has no record. `limit` belongs to one request and
 * starts as zero. The first wait sets it to a second from then, because the caller's thread serves other files too. */
void peer_owners_settle(uint64_t table, dev_t device, ino_t inode, uint64_t birth, struct timespec *limit);
void peer_owners_release(uint64_t table);
