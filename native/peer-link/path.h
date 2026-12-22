#pragma once
#include "protocol.h"
#include "locks.h"
#include "owners.h"
#include <sys/stat.h>

enum {
    peer_path_max = 4096,
    peer_walk_names = 16,
    peer_path_page = small_bytes - sizeof(uint32_t),
    directory_reply_too_large = 65536,
    directory_reply_slots_full
};

struct path_command {
    enum path_operation operation;
    uint32_t handle;
    unsigned flags;
    struct path_lock lock;
    uint32_t cache;
    char path[peer_path_max + 1];
};

struct path_result {
    char *directory;
    unsigned length;
    int opened;
    bool writable;
    bool append;
    bool claimed;
    /* What fstat said of the descriptor opened, after any truncation. */
    struct stat attributes;
    uint64_t birth;
    /* The mount's table of guest owners, or 0. */
    uint64_t owners;
};

int path_command(const void *body, size_t size, struct path_command *command);
int path_openat(int root, const char *path, uint64_t flags);
unsigned path_failure(char *body, int error);
unsigned path_opened(char *body, uint32_t handle, const struct path_result *result);
int path_execute(const struct path_command *command, int root, int handle, uint32_t handle_id, uint64_t owner,
    bool writable, bool handle_writable, const char *root_path, dev_t device, ino_t inode, char *body, struct path_result *result);
