#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <sys/types.h>

/* The owners that guests gave one export's files. JavaScript changes a table; the engine reads it for attributes. */
struct file_owner { uint32_t uid, gid; };

/* 0 without memory. */
uint64_t peer_owners_new(void);
bool peer_owners_find(uint64_t table, dev_t device, ino_t inode, struct file_owner *owner);
void peer_owners_default(uint64_t table, struct file_owner owner);
/* False without memory. */
bool peer_owners_set(uint64_t table, dev_t device, ino_t inode, struct file_owner owner);
void peer_owners_remove(uint64_t table, dev_t device, ino_t inode);
void peer_owners_release(uint64_t table);
