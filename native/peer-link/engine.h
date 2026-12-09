#pragma once
#include "../rdma/verbs-common.h"
#include "protocol.h"
#include <netinet/in.h>
#include <pthread.h>
#include <rdma/rdma_cma.h>
#include <stdatomic.h>

enum poll_policy { poll_fixed_tail, poll_adaptive_tail, poll_open_handles };

struct handle {
    int fd;
    uint32_t id, scope;
    bool writable, expired, gate_read, borrowed;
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
    struct { uint64_t arrived, verify_ns; } incoming[wire_slots];
};

struct read_work {
    unsigned lane, send_slot, receive_slot;
    uint64_t received;
    int fd;
    struct handle *handle;
    bool waiting, done;
};

struct filesystem_work {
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
    struct read_work work;
    struct filesystem_work filesystem[wire_slots];
    struct lease_admissions admissions;
    uint8_t key[key_bytes];
    bool server;
    enum poll_policy poll_policy;
    uint64_t tail_ns, last_request, request_gap;
    atomic_bool stopping;
    pthread_t thread, disk_thread;
    pthread_mutex_t lock;
    pthread_cond_t disk_ready;
    int signal;
    unsigned registered, descriptors, borrowed, rejected;
    uint32_t last_handle;
    uint64_t tid, disk_fallbacks, unsupported_nowait, uncached_nowait, wakes, requests, response_auth_ns, response_post_ns;
    bool ready, closed, disk_started, filesystem_enabled;
    int failure;
    void (*notify)(struct engine *);
};

bool link_listen(struct engine *e, uint16_t *port);
void *link_progress(void *opaque);
void link_wake(struct engine *e);
void link_stop(struct engine *e);
void link_release(struct engine *e);
int link_post(struct engine *e, unsigned lane, struct frame call, const void *data, void *destination, unsigned *slot);
int link_take(struct engine *e, unsigned lane, unsigned slot, void *bytes, struct timings *timings, bool spin, int *length);
void link_poll_locked(struct engine *e);
struct handle *link_handle(struct engine *e, uint32_t scope, uint32_t id);
int link_borrow(struct engine *e, uint32_t scope, uint32_t id, int *fd);
bool link_return(struct engine *e, uint32_t scope, uint32_t id);
int link_filesystem_reply(struct engine *e, unsigned slot, uint64_t id, const void *data, unsigned bytes, unsigned error);
