#pragma once
#include "../rdma/verbs-common.h"
#include "protocol.h"
#include "path.h"
#include <netinet/in.h>
#include <pthread.h>
#include <rdma/rdma_cma.h>
#include <stdatomic.h>

enum poll_policy { poll_fixed_tail, poll_adaptive_tail, poll_open_handles };

struct handle {
    int fd;
    uint32_t id, scope;
    uint64_t last_used;
    unsigned active_reads;
    bool writable, append, expired, gate_read, borrowed, notify_retirement;
    atomic_uint_fast64_t expires;
};

struct pending {
    uint64_t id, sent, arrived, wakes;
    struct frame call;
    struct timings timings;
    void *destination;
    int error;
    unsigned size, receive_slot;
    bool sent_done, received, consumed, waiting;
};

struct slot {
    struct frame *message;
    bool used, synthetic;
};

enum { max_mounts = 64, max_directory_pages = 8, disk_workers = 2 };

struct native_mount {
    uint32_t scope;
    int root;
    char *path;
    dev_t device;
    ino_t inode;
    uint64_t deadline;
    bool writable, retiring;
    uint64_t lock_owner;
};

struct directory_page {
    char *data;
    unsigned length, offset;
    uint32_t ticket, scope;
};

struct lane {
    struct rdma_cm_id *id;
    struct rdma_event_channel *events;
    struct ibv_comp_channel *channel;
    struct ibv_cq *cq;
    struct ibv_mr *mr;
    void *memory;
    size_t bytes, stride;
    uint32_t capacity;
    EVP_CIPHER_CTX *cipher;
    uint64_t sent_seq, received_seq, wakes;
    bool armed;
    struct slot receive[wire_slots], send[wire_slots];
    struct pending pending[lane_slots];
    struct { uint64_t arrived, verify_ns; bool needs_worker; } incoming[wire_slots];
};

struct read_work {
    unsigned lane, send_slot, receive_slot;
    uint64_t received;
    int fd;
    struct handle *handle;
    struct native_mount *mount;
    struct path_command path;
    uint64_t lock_owner;
    bool waiting, done, cleanup, read, exclusive;
};

struct disk_worker {
    struct engine *owner;
    struct read_work work;
    pthread_t thread;
};

struct command_work {
    uint64_t arrived;
    bool handed;
};

struct lease_observation {
    uint64_t time, deadline;
};

struct lease_admissions {
    struct lease_observation admitted, refused;
    uint64_t accepted, expired, late;
};

struct engine {
    struct sockaddr_in local, remote;
    struct rdma_event_channel *events;
    struct rdma_cm_id *listener;
    struct lane lanes[lane_count];
    struct handle handles[max_handles];
    struct native_mount mounts[max_mounts];
    struct directory_page pages[max_directory_pages];
    uint32_t last_page;
    struct disk_worker disk[disk_workers];
    unsigned next_lane;
    struct command_work commands[wire_slots];
    struct lease_admissions admissions;
    uint8_t key[key_bytes];
    bool server;
    enum poll_policy poll_policy;
    uint64_t tail_ns, last_request, request_gap;
    atomic_bool stopping;
    pthread_t thread;
    pthread_mutex_t lock;
    pthread_cond_t disk_ready;
    int signal;
    /* Lanes register at most the bytes their caller's memory admission reserved. */
    unsigned admitted, registered, descriptors, opening, borrowed, rejected;
    uint32_t last_handle;
    uint64_t tid, disk_fallbacks, unsupported_nowait, uncached_nowait, wakes, requests, response_auth_ns, response_post_ns;
    uint64_t owned_reads;
    unsigned disk_started;
    bool ready, closed;
    int failure;
    void (*notify)(struct engine *);
};

size_t link_lane_bytes(void);
bool link_listen(struct engine *e, uint16_t *port);
void *link_progress(void *opaque);
void link_wake(struct engine *e);
void link_stop(struct engine *e);
void link_release(struct engine *e);
int link_post(struct engine *e, unsigned lane, struct frame call, const void *data, void *destination, unsigned *slot);
int link_take(struct engine *e, unsigned lane, unsigned slot, void *bytes, struct timings *timings, bool spin, int *length);
void link_poll_locked(struct engine *e);
void link_completion_ready(struct engine *e, unsigned index);
int link_completion_fd(struct engine *e, unsigned index);
struct handle *link_handle(struct engine *e, uint32_t scope, uint32_t id);
int link_borrow(struct engine *e, uint32_t scope, uint32_t id, int *fd);
bool link_return(struct engine *e, uint32_t scope, uint32_t id);
int link_command_reply(struct engine *e, unsigned slot, uint64_t id, const void *data, unsigned bytes, unsigned error);
struct native_mount *link_mount(struct engine *e, uint32_t scope);
int link_register(struct engine *e, uint32_t scope, uint32_t *id, int fd, bool writable, bool append, uint64_t deadline, bool gate);
void link_mount_deadline(struct engine *e, struct native_mount *mount, uint64_t deadline);
