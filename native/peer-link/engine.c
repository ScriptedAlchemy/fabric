#define _GNU_SOURCE
#include "engine.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>
#include <stdlib.h>

static pthread_once_t file_limit_once = PTHREAD_ONCE_INIT;
static uint64_t file_limit = UINT64_MAX;
static atomic_uint_fast64_t open_files;

static void read_file_limit(void)
{
    struct rlimit limit;
    if (!getrlimit(RLIMIT_NOFILE, &limit) && limit.rlim_cur != RLIM_INFINITY)
        file_limit = limit.rlim_cur > reserved_descriptors ? limit.rlim_cur - reserved_descriptors : 0;
}

uint64_t link_file_limit(void)
{
    pthread_once(&file_limit_once, read_file_limit);
    return file_limit;
}

bool link_reserve_file(void)
{
    const uint64_t limit = link_file_limit();
    uint_fast64_t count = atomic_load_explicit(&open_files, memory_order_relaxed);
    while (count < limit)
        if (atomic_compare_exchange_weak_explicit(&open_files, &count, count + 1, memory_order_relaxed, memory_order_relaxed))
            return true;
    return false;
}

void link_release_file(void)
{
    atomic_fetch_sub_explicit(&open_files, 1, memory_order_relaxed);
}

static bool nonblocking(int fd)
{
    return fcntl(fd, F_SETFL, O_NONBLOCK) == 0;
}

void link_wake(struct engine *e)
{
    uint64_t one = 1;
    ssize_t written = write(e->signal, &one, sizeof(one));
    (void)written;
}

void link_stop(struct engine *e)
{
    atomic_store(&e->stopping, true);
    link_wake(e);
}

static void fail(struct engine *e, int error)
{
    if (!e->failure) e->failure = error ? error : EIO;
    link_stop(e);
}

static size_t lane_stride(unsigned index)
{
    return (sizeof(struct frame) + (index == lane_bulk ? bulk_bytes : small_bytes) + 4095) & ~(size_t)4095;
}

size_t link_lane_bytes(void)
{
    size_t bytes = 0;
    for (unsigned i = 0; i < lane_count; i++) bytes += 2 * wire_slots * lane_stride(i);
    return bytes;
}

static bool rocev2(struct engine *e, struct lane *lane)
{
    struct ibv_qp_attr attr;
    struct ibv_qp_init_attr initial;
    struct ibv_gid_entry gid;
    return !ibv_query_qp(lane->id->qp, &attr, IBV_QP_AV, &initial) && attr.ah_attr.is_global &&
        !ibv_query_gid_ex(lane->id->verbs, attr.ah_attr.port_num, attr.ah_attr.grh.sgid_index, &gid, 0) &&
        gid.gid_type == IBV_GID_TYPE_ROCE_V2 && !memcmp(gid.gid.raw + 12, &e->local.sin_addr, 4);
}

static bool repost(struct lane *lane, unsigned index)
{
    lane->receive[index].used = false;
    return post_receive(lane->id->qp, lane->receive[index].message,
        sizeof(struct frame) + lane->capacity, lane->mr->lkey, index);
}

static bool setup_lane(struct engine *e, unsigned index)
{
    struct lane *lane = &e->lanes[index];
    struct rdma_cm_id *id = lane->id;
    lane->capacity = index == lane_bulk ? bulk_bytes : small_bytes;
    lane->stride = lane_stride(index);
    lane->bytes = 2 * wire_slots * lane->stride;
    if (lane->bytes > e->admitted - e->registered) { errno = ENOMEM; return false; }
    lane->memory = mmap(NULL, lane->bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (lane->memory == MAP_FAILED) { lane->memory = NULL; return false; }
    lane->channel = ibv_create_comp_channel(id->verbs);
    if (!lane->channel || !nonblocking(lane->channel->fd)) return false;
    lane->cq = ibv_create_cq(id->verbs, 2 * wire_slots + 4, NULL, lane->channel, 0);
    if (!lane->cq) return false;
    struct ibv_qp_init_attr attr = {
        .send_cq = lane->cq, .recv_cq = lane->cq, .qp_type = IBV_QPT_RC,
        .cap = { .max_send_wr = wire_slots, .max_recv_wr = wire_slots, .max_send_sge = 1, .max_recv_sge = 1 }
    };
    if (rdma_create_qp(id, NULL, &attr)) return false;
    lane->mr = ibv_reg_mr(id->pd, lane->memory, lane->bytes, IBV_ACCESS_LOCAL_WRITE);
    if (!lane->mr) return false;
    pthread_mutex_lock(&e->lock);
    e->registered += lane->bytes;
    pthread_mutex_unlock(&e->lock);
    lane->cipher = EVP_CIPHER_CTX_new();
    if (!lane->cipher) return false;
    for (unsigned slot = 0; slot < wire_slots; slot++) {
        lane->receive[slot].message = (void *)((uint8_t *)lane->memory + slot * lane->stride);
        lane->send[slot].message = (void *)((uint8_t *)lane->memory + (slot + wire_slots) * lane->stride);
        if (!repost(lane, slot)) return false;
    }
    return true;
}

static void drain_cq(struct lane *lane)
{
    if (!lane->channel) return;
    struct ibv_cq *cq;
    void *context;
    while (!ibv_get_cq_event(lane->channel, &cq, &context)) {
        ibv_ack_cq_events(cq, 1);
        lane->armed = false;
    }
}

static void drain_cm(struct rdma_event_channel *events)
{
    if (!events) return;
    struct rdma_cm_event *event;
    while (!rdma_get_cm_event(events, &event)) {
        struct rdma_cm_id *pending = event->event == RDMA_CM_EVENT_CONNECT_REQUEST ? event->id : NULL;
        rdma_ack_cm_event(event);
        if (pending) {
            rdma_reject(pending, NULL, 0);
            rdma_destroy_id(pending);
        }
    }
}

static void destroy_lane(struct lane *lane)
{
    if (lane->id && lane->id->qp) rdma_destroy_qp(lane->id);
    if (lane->mr) ibv_dereg_mr(lane->mr);
    drain_cq(lane);
    if (lane->cq) ibv_destroy_cq(lane->cq);
    if (lane->channel) ibv_destroy_comp_channel(lane->channel);
    drain_cm(lane->events);
    if (lane->id) rdma_destroy_id(lane->id);
    if (lane->events) rdma_destroy_event_channel(lane->events);
    if (lane->memory) munmap(lane->memory, lane->bytes);
    EVP_CIPHER_CTX_free(lane->cipher);
}

static struct rdma_event_channel *make_events(void)
{
    struct rdma_event_channel *events = rdma_create_event_channel();
    if (events && !nonblocking(events->fd)) {
        rdma_destroy_event_channel(events);
        return NULL;
    }
    return events;
}

bool link_listen(struct engine *e, uint16_t *port)
{
    e->events = make_events();
    if (!e->events || rdma_create_id(e->events, &e->listener, NULL, RDMA_PS_TCP) ||
        rdma_bind_addr(e->listener, (struct sockaddr *)&e->local) || rdma_listen(e->listener, lane_count)) return false;
    *port = ntohs(rdma_get_src_port(e->listener));
    return true;
}

static struct rdma_cm_event *wait_cm(struct engine *e, struct rdma_event_channel *channel)
{
    const int setup_timeout_ms = 30000;
    struct pollfd fd[] = { { .fd = channel->fd, .events = POLLIN }, { .fd = e->signal, .events = POLLIN } };
    int ready;
    do { ready = poll(fd, 2, setup_timeout_ms); } while (ready < 0 && errno == EINTR);
    if (!ready) errno = ETIMEDOUT;
    if (atomic_load(&e->stopping)) { errno = ECANCELED; return NULL; }
    struct rdma_cm_event *event;
    return ready > 0 && fd[0].revents && !rdma_get_cm_event(channel, &event) ? event : NULL;
}

static bool expect_cm(struct engine *e, struct lane *lane, enum rdma_cm_event_type expected)
{
    struct rdma_cm_event *event = wait_cm(e, lane->events);
    if (!event) return false;
    bool ok = event->event == expected && !event->status;
    if (!ok) errno = event->event == RDMA_CM_EVENT_REJECTED ? EACCES : ENOTCONN;
    rdma_ack_cm_event(event);
    return ok;
}

struct proof { uint8_t lane, mac[key_bytes]; };

static bool lane_proof(struct engine *e, unsigned lane, struct proof *proof)
{
    const uint8_t label[] = { 'p', 'e', 'e', 'r', '-', 'l', 'i', 'n', 'k', lane };
    proof->lane = lane;
    return HMAC(EVP_sha256(), e->key, key_bytes, label, sizeof(label), proof->mac, NULL) != NULL;
}

static bool connect_lane(struct engine *e, unsigned index)
{
    struct lane *lane = &e->lanes[index];
    lane->events = make_events();
    if (!lane->events || rdma_create_id(lane->events, &lane->id, NULL, RDMA_PS_TCP) ||
        rdma_resolve_addr(lane->id, (struct sockaddr *)&e->local, (struct sockaddr *)&e->remote, 3000) ||
        !expect_cm(e, lane, RDMA_CM_EVENT_ADDR_RESOLVED) || rdma_resolve_route(lane->id, 3000) ||
        !expect_cm(e, lane, RDMA_CM_EVENT_ROUTE_RESOLVED) || !setup_lane(e, index)) return false;
    struct proof proof;
    if (!lane_proof(e, index, &proof)) return false;
    struct rdma_conn_param params = { .private_data = &proof, .private_data_len = sizeof(proof),
        .retry_count = 7, .rnr_retry_count = 3 };
    return !rdma_connect(lane->id, &params) && expect_cm(e, lane, RDMA_CM_EVENT_ESTABLISHED) && rocev2(e, lane);
}

static bool accept_lanes(struct engine *e)
{
    for (unsigned admitted = 0; admitted < lane_count;) {
        struct rdma_cm_event *event = wait_cm(e, e->events);
        if (!event) return false;
        if (event->event != RDMA_CM_EVENT_CONNECT_REQUEST) {
            rdma_ack_cm_event(event);
            continue;
        }
        struct rdma_cm_id *id = event->id;
        struct proof proof = { .lane = lane_count }, expected;
        const struct sockaddr_in *peer = (const struct sockaddr_in *)rdma_get_peer_addr(id);
        if (event->param.conn.private_data_len >= sizeof(proof))
            memcpy(&proof, event->param.conn.private_data, sizeof(proof));
        rdma_ack_cm_event(event);
        if (proof.lane >= lane_count || e->lanes[proof.lane].id || !peer || peer->sin_family != AF_INET ||
            peer->sin_addr.s_addr != e->remote.sin_addr.s_addr ||
            !lane_proof(e, proof.lane, &expected) || CRYPTO_memcmp(&proof, &expected, sizeof(proof))) {
            rdma_reject(id, NULL, 0);
            rdma_destroy_id(id);
            pthread_mutex_lock(&e->lock);
            e->rejected++;
            pthread_mutex_unlock(&e->lock);
            continue;
        }
        struct lane *lane = &e->lanes[proof.lane];
        lane->id = id;
        lane->events = make_events();
        struct rdma_conn_param params = { .rnr_retry_count = 3 };
        if (!lane->events || rdma_migrate_id(id, lane->events) || !setup_lane(e, proof.lane) ||
            rdma_accept(id, &params) || !expect_cm(e, lane, RDMA_CM_EVENT_ESTABLISHED) || !rocev2(e, lane)) return false;
        admitted++;
    }
    return true;
}

static bool tag(struct engine *e, unsigned index, bool acceptor, struct frame *frame, uint8_t result[16])
{
    uint8_t nonce[12] = { index, acceptor };
    for (unsigned i = 0; i < 8; i++) nonce[11 - i] = frame->seq >> (8 * i);
    EVP_CIPHER_CTX *cipher = e->lanes[index].cipher;
    uint8_t unused[16];
    int written;
    return EVP_EncryptInit_ex(cipher, EVP_aes_256_gcm(), NULL, e->key, nonce) &&
        EVP_EncryptUpdate(cipher, NULL, &written, (const uint8_t *)frame, offsetof(struct frame, tag)) &&
        (index == lane_bulk || !frame->length ||
            EVP_EncryptUpdate(cipher, NULL, &written, (const uint8_t *)(frame + 1), frame->length)) &&
        EVP_EncryptFinal_ex(cipher, unused, &written) && EVP_CIPHER_CTX_ctrl(cipher, EVP_CTRL_GCM_GET_TAG, 16, result);
}

static bool send_slot(struct engine *e, unsigned index, unsigned slot)
{
    struct lane *lane = &e->lanes[index];
    struct frame *frame = lane->send[slot].message;
    frame->seq = ++lane->sent_seq;
    uint64_t start = now();
    if (!tag(e, index, e->server, frame, frame->tag)) return false;
    uint64_t post = now();
    if (!post_message(lane->id->qp, frame, sizeof(*frame) + frame->length, lane->mr->lkey, slot, true)) return false;
    if (frame->direction == reply) {
        e->response_auth_ns += post - start;
        e->response_post_ns += now() - post;
    }
    lane->send[slot].used = true;
    return true;
}

int link_post(struct engine *e, unsigned index, struct frame request, const void *data, void *destination, unsigned *slot)
{
    struct lane *lane = &e->lanes[index];
    if (atomic_load(&e->stopping) || !e->ready) return ENOTCONN;
    for (unsigned i = 0; i < lane_slots; i++) {
        struct pending *pending = &lane->pending[i];
        if (pending->id) continue;
        uint64_t start = now();
        request.id = lane->sent_seq + 1;
        *lane->send[i].message = request;
        if (request.length) memcpy(lane->send[i].message + 1, data, request.length);
        *pending = (struct pending){ .id = request.id, .sent = start, .wakes = lane->wakes, .call = request, .destination = destination };
        if (!send_slot(e, index, i)) {
            pending->id = 0;
            fail(e, EIO);
            return EIO;
        }
        pending->timings.post_ns = now() - start;
        *slot = i;
        return 0;
    }
    return EAGAIN;
}

static void release_pending(struct pending *pending)
{
    if (pending->consumed && pending->sent_done) *pending = (struct pending){ 0 };
}

int link_take(struct engine *e, unsigned index, unsigned slot, void *bytes, struct timings *timings, bool spin, int *length)
{
    struct lane *lane = &e->lanes[index];
    struct pending *pending = &lane->pending[slot];
    if (atomic_load(&e->stopping)) return ENOTCONN;
    if (!pending->received) return EINPROGRESS;
    uint64_t copy = now();
    pending->timings.taken_at_ns = copy;
    pending->timings.completion_ns = copy - pending->arrived;
    if (!pending->destination) {
        if (pending->size) memcpy(bytes, lane->receive[pending->receive_slot].message + 1, pending->size);
        pending->timings.copy_ns = now() - copy;
    }
    pending->timings.spin_hit = spin;
    if (timings) memcpy(timings, &pending->timings, sizeof(*timings));
    *length = pending->size;
    int error = pending->error;
    if (!pending->destination && !repost(lane, pending->receive_slot)) {
        fail(e, EIO);
        return EIO;
    }
    pending->consumed = true;
    release_pending(pending);
    return error;
}

static void file_result(struct frame *result, ssize_t bytes)
{
    if (bytes < 0) {
        result->error = errno;
        result->length = 0;
    } else {
        result->length = bytes;
    }
}

static uint64_t mount_end(const struct native_mount *mount)
{
    return mount->lapse > UINT64_MAX - mount->deadline ? UINT64_MAX : mount->deadline + mount->lapse;
}

/* The mount's membership view is overdue. Nothing is admitted on it, and a fresh view can still arrive. */
static bool mount_lapsed(const struct native_mount *mount, uint64_t time)
{
    return mount && time >= mount->deadline && time < mount_end(mount);
}

static bool valid_lease(const struct handle *handle)
{
    return handle && now() < link_handle_deadline(handle);
}

static uint64_t idle_handle_deadline(const struct handle *handle)
{
    if (handle->holds_map_claim) return UINT64_MAX;
    return handle->last_used + 30ULL * 60 * 1000000000;
}

static void record_admission(struct engine *e, struct lease_observation check, bool admitted)
{
    struct lease_admissions *audit = &e->admissions;
    if (admitted) {
        audit->accepted++;
        audit->admitted = check;
        audit->late += check.time >= check.deadline;
    } else {
        audit->expired++;
        if (check.deadline > audit->refused.deadline || !audit->refused.time) audit->refused = check;
    }
}

/* Four bytes of handle ID index sparse pages. Workers keep stable pointers to the separately allocated handles. */
struct handle_page {
    void *slots[256];
    unsigned used;
};

struct handle *link_handle_by_id(struct engine *e, uint32_t id)
{
    struct handle_page *page = e->handles;
    for (unsigned shift = 24; page && shift; shift -= 8) page = page->slots[(id >> shift) & 255];
    return page ? page->slots[id & 255] : NULL;
}

static bool insert_handle(struct handle_page **root, unsigned shift, struct handle *handle)
{
    if (!*root) *root = calloc(1, sizeof(**root));
    struct handle_page *page = *root;
    if (!page) return false;
    unsigned slot = (handle->id >> shift) & 255;
    if (shift) {
        struct handle_page *child = page->slots[slot];
        const bool existed = child != NULL;
        if (!insert_handle(&child, shift - 8, handle)) {
            if (!page->used) { free(page); *root = NULL; }
            return false;
        }
        if (!existed) page->used++;
        page->slots[slot] = child;
    } else {
        page->slots[slot] = handle;
        page->used++;
    }
    return true;
}

static struct handle_page *delete_handle(struct handle_page *page, unsigned shift, uint32_t id)
{
    unsigned slot = (id >> shift) & 255;
    page->slots[slot] = shift ? delete_handle(page->slots[slot], shift - 8, id) : NULL;
    if (page->slots[slot] || --page->used) return page;
    free(page);
    return NULL;
}

struct handle *link_handle(struct engine *e, uint32_t scope, uint32_t id)
{
    struct handle *handle = link_handle_by_id(e, id);
    return handle && handle->scope == scope ? handle : NULL;
}

uint64_t link_handle_deadline(const struct handle *handle)
{
    return handle->mount && handle->mount->deadline < handle->expires ? handle->mount->deadline : handle->expires;
}

uint64_t link_handle_end(const struct handle *handle)
{
    const uint64_t end = handle->mount ? mount_end(handle->mount) : UINT64_MAX;
    return end < handle->expires ? end : handle->expires;
}

static void place_expiry(struct engine *e, size_t slot, struct handle *handle)
{
    e->expiry[slot] = handle;
    handle->heap_slot = slot;
}

static void order_expiry(struct engine *e, size_t slot, struct handle *handle)
{
    while (slot) {
        size_t parent = (slot - 1) / 2;
        if (e->expiry[parent]->reap_at <= handle->reap_at) break;
        place_expiry(e, slot, e->expiry[parent]);
        slot = parent;
    }
    for (size_t child = 2 * slot + 1; child < e->expiry_count; child = 2 * slot + 1) {
        if (child + 1 < e->expiry_count && e->expiry[child + 1]->reap_at < e->expiry[child]->reap_at) child++;
        if (e->expiry[child]->reap_at >= handle->reap_at) break;
        place_expiry(e, slot, e->expiry[child]);
        slot = child;
    }
    place_expiry(e, slot, handle);
}

static void unschedule_expiry(struct engine *e, struct handle *handle)
{
    size_t slot = handle->heap_slot;
    if (slot == SIZE_MAX) return;
    struct handle *last = e->expiry[--e->expiry_count];
    if (slot < e->expiry_count) order_expiry(e, slot, last);
    handle->heap_slot = SIZE_MAX;
}

static void schedule_expiry(struct engine *e, struct handle *handle)
{
    uint64_t idle = idle_handle_deadline(handle);
    uint64_t expires = handle->mount && !handle->mount->expired ? handle->expires : link_handle_deadline(handle);
    handle->reap_at = idle < expires ? idle : expires;
    size_t slot = handle->heap_slot;
    if (slot == SIZE_MAX) slot = e->expiry_count++;
    order_expiry(e, slot, handle);
}

void link_handle_expire(struct engine *e, struct handle *handle, uint64_t deadline)
{
    handle->expires = deadline;
    schedule_expiry(e, handle);
    if (e->ready) link_wake(e);
}

struct native_mount *link_mount(struct engine *e, uint32_t scope)
{
    if (!scope) return NULL;
    for (unsigned i = 0; i < max_mounts; i++) if (e->mounts[i].scope == scope) return &e->mounts[i];
    return NULL;
}

int link_register(struct engine *e, uint32_t scope, uint32_t *id, int fd, bool writable, bool append, uint64_t deadline, bool gate)
{
    if (atomic_load(&e->stopping)) return ENOTCONN;
    if (e->last_handle == UINT32_MAX) return EOVERFLOW;
    uint32_t next = *id > e->last_handle ? *id : e->last_handle + 1;
    if (e->descriptors == e->expiry_capacity) {
        if (e->expiry_capacity > SIZE_MAX / 2 / sizeof(*e->expiry)) return ENOMEM;
        size_t capacity = e->expiry_capacity ? 2 * e->expiry_capacity : 16;
        struct handle **expiry = realloc(e->expiry, capacity * sizeof(*expiry));
        if (!expiry) return ENOMEM;
        e->expiry = expiry;
        e->expiry_capacity = capacity;
    }
    struct native_mount *mount = link_mount(e, scope);
    if (mount && mount->root < 0) mount = NULL;
    struct handle **first = mount ? &mount->handles : &e->standalone_handles;
    struct handle *handle = malloc(sizeof(*handle));
    if (!handle) return ENOMEM;
    *handle = (struct handle){ .id = next, .scope = scope, .fd = fd, .last_used = now(), .mount = mount,
        .writable = writable, .append = append, .gate_read = gate, .next = *first, .heap_slot = SIZE_MAX,
        .expires = mount ? UINT64_MAX : deadline };
    if (!insert_handle(&e->handles, 24, handle)) { free(handle); return ENOMEM; }
    if (*first) (*first)->previous = handle;
    *first = handle;
    schedule_expiry(e, handle);
    e->last_handle = *id = next;
    e->descriptors++;
    if (e->ready) link_wake(e);
    return 0;
}

static void mount_changed(struct engine *e)
{
    pthread_cond_broadcast(&e->disk_ready);
    if (e->ready) link_wake(e);
}

bool link_mount_renew(struct engine *e, struct native_mount *mount, uint64_t deadline)
{
    if (mount->retiring || now() >= mount_end(mount)) return false;
    mount->deadline = deadline;
    mount_changed(e);
    return true;
}

void link_mount_close(struct engine *e, struct native_mount *mount)
{
    const uint64_t time = now();
    if (time < mount->deadline) mount->deadline = time;
    mount->lapse = 0;
    mount_changed(e);
}

static bool disk_owns(struct engine *e, struct handle *handle)
{
    if (!handle) return false;
    for (unsigned i = 0; i < disk_workers; i++) {
        const struct read_work *work = &e->disk[i].work;
        if ((work->waiting || work->done) && work->handle == handle) return true;
    }
    return false;
}

static bool disk_exclusive_owns(struct engine *e, struct handle *handle)
{
    if (!handle) return false;
    for (unsigned i = 0; i < disk_workers; i++) {
        const struct read_work *work = &e->disk[i].work;
        if ((work->waiting || work->done) && work->handle == handle && work->exclusive) return true;
    }
    return false;
}

static struct read_work *idle_worker(struct engine *e)
{
    for (unsigned i = 0; i < disk_workers; i++) {
        struct read_work *work = &e->disk[i].work;
        if (!work->waiting && !work->done) return work;
    }
    return NULL;
}

static uint32_t request_handle(const struct frame *frame)
{
    if (frame->op == op_filesystem_page_release) return 0;
    if (frame->op != op_path) return frame->handle;
    if (frame->handle || !frame->length) return 0;
    const uint8_t *command = (const void *)(frame + 1);
    uint32_t id = 0;
    if (frame->length == 6 && (*command == path_close || *command == path_file_getattr))
        memcpy(&id, command + 2, sizeof(id));
    if ((frame->length == 28 && (*command == path_lock || *command == path_get_lock)) ||
        (frame->length == 12 && *command == path_claim_mapping))
        memcpy(&id, command + 4, sizeof(id));
    return id;
}

int link_borrow(struct engine *e, uint32_t scope, uint32_t id, int *fd)
{
    if (atomic_load(&e->stopping)) return ENOTCONN;
    struct handle *handle = link_handle(e, scope, id);
    if (!handle) return EBADF;
    if (handle->borrowed || disk_owns(e, handle)) return EAGAIN;
    for (unsigned lane = 0; lane < lane_count; lane++) {
        for (unsigned slot = 0; slot < wire_slots; slot++) {
            if (!e->lanes[lane].incoming[slot].arrived) continue;
            const struct frame *queued = e->lanes[lane].receive[slot].message;
            if (queued->scope == scope && request_handle(queued) == id) return EAGAIN;
        }
    }
    const struct lease_observation check = { now(), link_handle_deadline(handle) };
    if (check.time >= idle_handle_deadline(handle) && check.time < check.deadline) return EBADF;
    const bool admitted = check.time < check.deadline;
    record_admission(e, check, admitted);
    if (!admitted) return ETIMEDOUT;
    handle->last_used = check.time;
    handle->borrowed = true;
    e->borrowed++;
    *fd = handle->fd;
    return 0;
}

bool link_return(struct engine *e, uint32_t scope, uint32_t id)
{
    struct handle *handle = link_handle(e, scope, id);
    if (!handle || !handle->borrowed) return false;
    handle->borrowed = false;
    e->borrowed--;
    if (handle->heap_slot == SIZE_MAX) schedule_expiry(e, handle);
    pthread_cond_broadcast(&e->disk_ready);
    link_wake(e);
    return true;
}

static void remove_handle(struct engine *e, struct handle *handle)
{
    struct native_mount *mount = handle->mount;
    if (mount) peer_locks_release_handle(mount->lock_owner, handle->id);
    if (handle->next) handle->next->previous = handle->previous;
    if (handle->previous) handle->previous->next = handle->next;
    else if (mount) mount->handles = handle->next;
    else e->standalone_handles = handle->next;
    e->handles = delete_handle(e->handles, 24, handle->id);
    unschedule_expiry(e, handle);
    e->descriptors--;
    link_release_file();
    if (handle->notify_retirement) e->notify(e);
    free(handle);
}

static void close_handle(struct engine *e, struct handle *handle)
{
    close(handle->fd);
    remove_handle(e, handle);
}

static void free_directory_page(struct directory_page *page)
{
    free(page->data);
    *page = (struct directory_page){ 0 };
}

static struct directory_page *find_directory_page(struct engine *e, uint32_t scope, uint32_t ticket)
{
    if (ticket) {
        for (unsigned i = 0; i < max_directory_pages; i++) {
            struct directory_page *page = &e->pages[i];
            if (page->scope == scope && page->ticket == ticket) return page;
        }
    }
    return NULL;
}

static void directory_page(struct frame *result, struct directory_page *page)
{
    char *body = (void *)(result + 1);
    unsigned bytes = page->length - page->offset;
    if (bytes > peer_path_page) bytes = peer_path_page;
    uint32_t next = page->offset + bytes < page->length ? page->ticket : 0;
    memcpy(body, &next, sizeof(next));
    memcpy(body + sizeof(next), page->data + page->offset, bytes);
    result->length = sizeof(next) + bytes;
    page->offset += bytes;
    if (!next) {
        free_directory_page(page);
    }
}

static void path_error(struct frame *result, int error)
{
    uint32_t *ticket = (void *)(result + 1);
    *ticket = 0;
    char *body = (void *)(ticket + 1);
    uint64_t limit = error == EMFILE ? link_file_limit() : UINT64_MAX;
    unsigned bytes = limit != UINT64_MAX ? (unsigned)snprintf(body, peer_path_page,
        "{\"error\":{\"code\":\"EMFILE\",\"message\":\"Too many open filesystem handles (limit %llu from RLIMIT_NOFILE minus %u reserved descriptors)\"}}",
        (unsigned long long)limit, (unsigned)reserved_descriptors) : path_failure(body, error);
    result->length = sizeof(*ticket) + bytes;
}

static void complete_path(struct engine *e, const struct read_work *work, struct frame *frame,
    struct path_result *result, int error)
{
    uint32_t *ticket = (void *)(frame + 1);
    *ticket = 0;
    if (work->path.operation == path_open) {
        e->opening--;
        if (result->opened >= 0) {
            uint32_t id = 1;
            error = link_register(e, work->mount->scope, &id, result->opened, result->writable, result->append, work->mount->deadline, false);
            if (error) close(result->opened);
            else result->length = path_opened((void *)(ticket + 1), id, result);
        }
        if (error) link_release_file();
    }
    if (result->directory) {
        struct directory_page transient = { .data = result->directory, .length = result->length };
        struct directory_page *page = &transient;
        if (result->length > peer_path_page) {
            page = NULL;
            for (unsigned i = 0; i < max_directory_pages; i++) if (!e->pages[i].ticket) { page = &e->pages[i]; break; }
            if (!page || e->last_page == UINT32_MAX) {
                free(result->directory);
                path_error(frame, directory_reply_slots_full);
                return;
            }
            *page = transient;
            page->ticket = ++e->last_page;
            page->scope = frame->scope;
        }
        directory_page(frame, page);
    } else if (error) path_error(frame, error);
    else frame->length = sizeof(*ticket) + result->length;
}

static int write_file(const struct read_work *work, const struct frame *request)
{
    const uint8_t *bytes = (const void *)(request + 1);
    size_t done = 0;
    while (done < request->length) {
        ssize_t count = work->handle->append
            ? write(work->fd, bytes + done, request->length - done)
            : pwrite(work->fd, bytes + done, request->length - done, request->offset + done);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return count < 0 ? errno : EIO;
        done += count;
    }
    return 0;
}

static void *disk_work(void *opaque)
{
    struct disk_worker *worker = opaque;
    struct engine *e = worker->owner;
    pthread_mutex_lock(&e->lock);
    for (;;) {
        while (!worker->work.waiting && !atomic_load(&e->stopping)) pthread_cond_wait(&e->disk_ready, &e->lock);
        if (atomic_load(&e->stopping)) break;
        struct read_work work = worker->work;
        if (work.cleanup) {
            pthread_mutex_unlock(&e->lock);
            close(work.fd);
            pthread_mutex_lock(&e->lock);
            remove_handle(e, work.handle);
            worker->work = (struct read_work){ 0 };
            link_wake(e);
            continue;
        }
        const struct native_mount *mount = work.handle ? work.handle->mount : work.mount;
        struct lease_observation check = { .time = now() };
        while (!atomic_load(&e->stopping) && (mount_lapsed(mount, check.time) ||
            (work.handle && work.handle->gate_read && valid_lease(work.handle)))) {
            pthread_cond_wait(&e->disk_ready, &e->lock);
            check.time = now();
        }
        if (atomic_load(&e->stopping)) break;
        struct lane *lane = &e->lanes[work.lane];
        struct frame *result = lane->send[work.send_slot].message;
        const struct frame *request = lane->receive[work.receive_slot].message;
        check.deadline = work.handle ? link_handle_deadline(work.handle) : work.mount->deadline;
        const bool admitted = check.time < check.deadline;
        record_admission(e, check, admitted);
        if (admitted && work.handle) work.handle->last_used = check.time;
        pthread_mutex_unlock(&e->lock);
        struct path_result path = { .opened = -1, .owners = work.mount ? work.mount->owners : 0 };
        int error = 0;
        if (work.mount) {
            char *body = (void *)(result + 1);
            error = !admitted ? ETIMEDOUT : path_execute(&work.path, work.mount->root, work.fd, work.path.handle,
                work.lock_owner, work.mount->writable, work.handle && work.handle->writable,
                work.mount->path, work.mount->device, work.mount->inode,
                body + sizeof(uint32_t), &path);
        } else if (!admitted) {
            result->error = ETIMEDOUT;
        } else if (result->op == op_close) {
            close(work.fd);
        } else if (result->op == op_truncate) {
            if (ftruncate(work.fd, request->offset)) result->error = errno;
        } else if (result->op == op_write) {
            result->error = write_file(&work, request);
        } else {
            file_result(result, pread(work.fd, result + 1, request->requested, request->offset));
        }
        result->read_ns += now() - check.time;
        pthread_mutex_lock(&e->lock);
        if (work.mount) complete_path(e, &work, result, &path, error);
        if (work.handle && path.claimed) work.handle->holds_map_claim = true;
        if (work.handle && !error && admitted && (work.mount ? work.path.operation == path_close : result->op == op_close)) {
            remove_handle(e, work.handle);
            worker->work.handle = NULL;
        } else if (work.read && work.handle && work.handle->active_reads) work.handle->active_reads--;
        worker->work.done = true;
        worker->work.waiting = false;
        link_wake(e);
    }
    pthread_mutex_unlock(&e->lock);
    return NULL;
}

static void enqueue_disk(struct engine *e, struct read_work *job, struct handle *handle,
    unsigned lane, unsigned tx, unsigned rx, uint64_t arrived)
{
    e->lanes[lane].send[tx].used = true;
    const struct frame *request = e->lanes[lane].receive[rx].message;
    *job = (struct read_work){ .lane = lane, .send_slot = tx, .receive_slot = rx, .fd = handle->fd,
        .handle = handle, .waiting = true, .received = arrived,
        .read = request->op == op_read,
        .exclusive = request->op == op_write || request->op == op_truncate || request->op == op_close };
    e->disk_fallbacks++;
    pthread_cond_broadcast(&e->disk_ready);
}

static bool finish_reply(struct engine *e, unsigned index, unsigned tx, unsigned rx, uint64_t arrived)
{
    struct lane *lane = &e->lanes[index];
    struct frame *result = lane->send[tx].message;
    result->service_ns = now() - arrived;
    if (!repost(lane, rx) || !send_slot(e, index, tx)) return false;
    e->requests++;
    return true;
}

/* A request is answered at once, handed to a disk worker, or left queued until a worker is free. */
enum outcome { request_failed, request_answered, request_handed, request_deferred };

static enum outcome queue_path(struct engine *e, struct read_work *job, unsigned index, unsigned tx, unsigned rx, uint64_t arrived)
{
    struct lane *lane = &e->lanes[index];
    const struct frame *request = lane->receive[rx].message;
    struct frame *result = lane->send[tx].message;
    struct native_mount *mount = link_mount(e, request->scope);
    int error = mount ? 0 : EACCES;
    if (mount) {
        const struct lease_observation check = { now(), mount->deadline };
        if (mount_lapsed(mount, check.time)) return request_deferred;
        struct directory_page *page = find_directory_page(e, request->scope, request->handle);
        if (check.time >= check.deadline) {
            record_admission(e, check, false);
            if (page) free_directory_page(page);
            error = ETIMEDOUT;
        } else if (request->handle) {
            if (page) {
                record_admission(e, check, true);
                directory_page(result, page);
                return request_answered;
            }
            error = EINVAL;
        } else {
            struct path_command command = { 0 };
            error = path_command(request + 1, request->length, &command);
            struct handle *handle = NULL;
            if (!error && command.handle) {
                struct handle *candidate = link_handle_by_id(e, command.handle);
                if (candidate) {
                    if (candidate->scope == request->scope) handle = candidate;
                    else error = EBADF;
                } else if (command.operation != path_close) error = EBADF;
            }
            if (handle && check.time >= idle_handle_deadline(handle)) error = EBADF;
            if (!error && !job) return request_deferred;
            if (!error && command.operation == path_open && !link_reserve_file()) error = EMFILE;
            if (!error) {
                if (command.operation == path_open) e->opening++;
                lane->send[tx].used = true;
                *job = (struct read_work){ .path = command, .handle = handle, .mount = mount, .fd = handle ? handle->fd : -1,
                    .lock_owner = mount->lock_owner,
                    .waiting = true, .lane = index, .send_slot = tx, .receive_slot = rx, .received = arrived,
                    .exclusive = command.operation == path_close || command.operation == path_lock ||
                        command.operation == path_claim_mapping };
                pthread_cond_broadcast(&e->disk_ready);
                return request_handed;
            }
        }
    }
    path_error(result, error);
    return request_answered;
}

int link_command_reply(struct engine *e, unsigned rx, uint64_t id, const void *data, unsigned bytes, unsigned error)
{
    struct lane *lane = &e->lanes[lane_small];
    struct command_work *work = &e->commands[rx];
    if (atomic_load(&e->stopping)) return ENOTCONN;
    if (!work->handed) return EINVAL;
    const struct frame *request = lane->receive[rx].message;
    if (request->id != id || bytes > request->requested) return EINVAL;
    unsigned tx = lane_slots;
    while (tx < wire_slots && lane->send[tx].used) tx++;
    if (tx == wire_slots) return EAGAIN;
    struct frame *result = lane->send[tx].message;
    *result = (struct frame){ .id = id, .scope = request->scope, .handle = request->handle, .op = request->op,
        .direction = reply, .requested = request->requested, .length = bytes, .error = error };
    lane->send[tx].synthetic = false;
    if (bytes) memcpy(result + 1, data, bytes);
    uint64_t arrived = work->arrived;
    *work = (struct command_work){ 0 };
    if (!finish_reply(e, lane_small, tx, rx, arrived)) {
        fail(e, EIO);
        return EIO;
    }
    return 0;
}

/* A request that needs a disk worker when none is free is left queued and answered later. */
static enum outcome service(struct engine *e, struct read_work *job, unsigned index, unsigned tx, unsigned rx,
    uint64_t arrived, uint64_t verify_ns)
{
    struct lane *lane = &e->lanes[index];
    struct frame *request = lane->receive[rx].message, *result = lane->send[tx].message;
    const uint32_t scope = request->scope, handle_id = request->handle;
    *result = (struct frame){ .id = request->id, .scope = scope, .handle = handle_id, .op = request->op,
        .direction = reply, .verify_ns = verify_ns, .requested = request->requested };
    if (request->op == op_filesystem_page_release) {
        struct directory_page *page = find_directory_page(e, scope, handle_id);
        if (page) free_directory_page(page);
    } else if (request->op == op_path) {
        lane->send[tx].synthetic = false;
        enum outcome queued = queue_path(e, job, index, tx, rx, arrived);
        if (queued != request_answered) return queued;
    } else if (request->op == op_echo && !scope && !handle_id) {
        struct slot *slot = &lane->send[tx];
        if (!slot->synthetic) {
            memset(result + 1, 0x53, lane->capacity);
            slot->synthetic = true;
        }
        result->length = request->requested;
    } else {
        struct handle *handle = link_handle(e, scope, handle_id);
        const struct lease_observation check = { now(), handle ? link_handle_deadline(handle) : 0 };
        if (handle && mount_lapsed(handle->mount, check.time)) return request_deferred;
        bool worker = false;
        if (!handle) {
            result->error = EBADF;
        } else if (check.time >= check.deadline) {
            record_admission(e, check, false);
            result->error = ETIMEDOUT;
        } else if (check.time >= idle_handle_deadline(handle)) {
            result->error = EBADF;
        } else if (request->op == op_close) {
            worker = true;
        } else if (request->op == op_truncate || request->op == op_write) {
            if (handle->writable) worker = true;
            else result->error = EACCES;
        } else if (request->op == op_read) {
            handle->last_used = check.time;
            lane->send[tx].synthetic = false;
            if (handle->gate_read) {
                worker = true;
            } else {
                struct iovec iov = { .iov_base = result + 1, .iov_len = request->requested };
                ssize_t bytes = preadv2(handle->fd, &iov, 1, request->offset, RWF_NOWAIT);
                result->read_ns = now() - check.time;
                if (bytes < 0 && (errno == EAGAIN || errno == EOPNOTSUPP || errno == ENOSYS || errno == EINVAL)) {
                    if (!job) return request_deferred;
                    if (errno == EAGAIN) e->uncached_nowait++;
                    else e->unsupported_nowait++;
                    worker = true;
                } else {
                    record_admission(e, check, true);
                    file_result(result, bytes);
                }
            }
        } else {
            result->error = EINVAL;
        }
        if (worker) {
            if (!job) return request_deferred;
            if (request->op == op_read) handle->active_reads++;
            enqueue_disk(e, job, handle, index, tx, rx, arrived);
            return request_handed;
        }
    }
    return finish_reply(e, index, tx, rx, arrived) ? request_answered : request_failed;
}

static bool reads(const struct frame *frame)
{
    if (frame->op == op_read) return true;
    return frame->op == op_path && !frame->handle && frame->length == 6 && *(const uint8_t *)(frame + 1) == path_file_getattr;
}

/* A request waits while its mount has lapsed, except the release of a reply page, which grants no access.
 * It waits while its descriptor is borrowed or with a disk worker. It also waits behind an earlier request on
 * the same descriptor in either lane unless both only read, so writes, truncates and closes keep their order. */
static bool blocked(struct engine *e, unsigned index, unsigned rx)
{
    const struct frame *queued = e->lanes[index].receive[rx].message;
    const uint32_t id = request_handle(queued);
    struct handle *handle = link_handle(e, queued->scope, id);
    if (queued->op != op_filesystem_page_release &&
        mount_lapsed(handle ? handle->mount : link_mount(e, queued->scope), now())) return true;
    if (!handle) return false;
    if (handle->borrowed) return true;
    // Any later operation waits for an outstanding worker operation on the same descriptor. Independent reads are
    // the exception and may share the two worker slots; an outstanding mutation still orders a later read.
    if (queued->op != op_read) {
        if (disk_owns(e, handle)) return true;
    } else if (disk_exclusive_owns(e, handle)) {
        return true;
    }
    const uint64_t arrived = e->lanes[index].incoming[rx].arrived;
    for (unsigned i = 0; i < lane_count; i++) {
        for (unsigned j = 0; j < wire_slots; j++) {
            const uint64_t other = e->lanes[i].incoming[j].arrived;
            if (!other || (i == index && j == rx)) continue;
            const struct frame *earlier = e->lanes[i].receive[j].message;
            const bool before = other < arrived || (other == arrived && i == index && earlier->seq < queued->seq);
            if (!before || earlier->scope != queued->scope || request_handle(earlier) != id) continue;
            if (!(reads(earlier) && reads(queued))) return true;
        }
    }
    // A fallback read is queued until a worker is free. Cap same-handle overlap at the two workers even when many
    // independent positional reads arrive together; immediate NOWAIT reads remain free to answer in place.
    if (queued->op == op_read && e->lanes[index].incoming[rx].needs_worker) {
        bool worker_free = false;
        for (unsigned w = 0; w < disk_workers; w++) {
            const struct read_work *work = &e->disk[w].work;
            if (!work->waiting && !work->done) worker_free = true;
        }
        if (!worker_free && handle->active_reads >= disk_workers) return true;
    }
    return false;
}

/* The engine queues at most one worker operation on each descriptor. A disk worker is taken only by a request that
 * needs one, so a cached read or an immediate reply proceeds while both workers are busy. Lanes with a free reply
 * slot take turns, oldest request first within each lane, so a full bulk lane does not hold up small requests. */
static bool service_ready(struct engine *e)
{
    for (unsigned i = 0; i < disk_workers; i++) {
        struct read_work *work = &e->disk[i].work;
        if (work->done) {
            work->done = false;
            struct handle *handle = work->handle;
            if (handle && handle->heap_slot == SIZE_MAX && !handle->borrowed && !disk_owns(e, handle)) schedule_expiry(e, handle);
            if (!finish_reply(e, work->lane, work->send_slot, work->receive_slot, work->received)) return false;
        }
    }
    for (;;) {
        struct read_work *job = idle_worker(e);
        bool served = false;
        for (unsigned turn = 0; turn < lane_count && !served; turn++) {
            const unsigned index = (e->next_lane + turn) % lane_count;
            struct lane *lane = &e->lanes[index];
            unsigned tx = lane_slots;
            while (tx < wire_slots && lane->send[tx].used) tx++;
            if (tx == wire_slots) continue;
            for (;;) {
                uint64_t oldest = UINT64_MAX;
                unsigned rx = wire_slots;
                for (unsigned j = 0; j < wire_slots; j++) {
                    uint64_t arrived = lane->incoming[j].arrived;
                    if (!arrived || (lane->incoming[j].needs_worker && !job)) continue;
                    if (arrived < oldest) {
                        if (blocked(e, index, j)) continue;
                        oldest = arrived;
                        rx = j;
                    }
                }
                if (rx == wire_slots) break;
                enum outcome outcome = service(e, job, index, tx, rx, oldest, lane->incoming[rx].verify_ns);
                if (outcome == request_failed) return false;
                if (outcome == request_deferred) {
                    lane->incoming[rx].needs_worker = true;
                    continue;
                }
                lane->incoming[rx].arrived = 0;
                lane->incoming[rx].needs_worker = false;
                e->next_lane = (index + 1) % lane_count;
                served = true;
                break;
            }
        }
        if (!served) return true;
    }
}

static bool receive_frame(struct engine *e, unsigned index, unsigned slot, uint32_t bytes)
{
    uint64_t arrived = now();
    struct lane *lane = &e->lanes[index];
    struct frame *frame = lane->receive[slot].message;
    uint8_t expected[16];
    if (bytes < sizeof(*frame) || !valid_frame_header(frame) ||
        frame->seq != lane->received_seq + 1 ||
        frame->length > lane->capacity || bytes - sizeof(*frame) != frame->length ||
        !tag(e, index, !e->server, frame, expected) || CRYPTO_memcmp(expected, frame->tag, sizeof(expected))) return false;
    lane->received_seq++;
    lane->receive[slot].used = true;
    uint64_t verified = now();
    if (frame->direction == call) {
        if (frame->op == op_filesystem || frame->op == op_application) {
            if (index != lane_small || frame->id != frame->seq || frame->error ||
                !frame->scope || (frame->scope >= 0x80000000u) == e->server || frame->offset || frame->requested != small_bytes ||
                (!!frame->handle != !frame->length) ||
                (frame->op == op_application && frame->handle > 1)) return false;
            e->last_request = arrived;
            e->commands[slot].arrived = arrived;
            e->notify(e);
            return true;
        }
        if (frame->op == op_filesystem_page_release) {
            if (index != lane_small || frame->id != frame->seq || frame->error ||
                (frame->scope >= 0x80000000u) == e->server) return false;
        } else if (frame->op == op_path) {
            if (index != lane_small || frame->id != frame->seq || frame->error || !frame->scope ||
                (frame->scope >= 0x80000000u) == e->server || frame->offset || frame->requested != small_bytes ||
                (!!frame->handle != !frame->length)) return false;
        } else if (frame->id != frame->seq || frame->requested > lane->capacity ||
            frame->requested > INT64_MAX - frame->offset ||
            (frame->op == op_write ? frame->length != frame->requested : frame->length) ||
            ((frame->op == op_close || frame->op == op_truncate) && frame->requested)) return false;
        if (e->poll_policy == poll_adaptive_tail && e->last_request) {
            uint64_t gap = arrived - e->last_request;
            if (gap > max_tail_us * 1000) gap = max_tail_us * 1000;
            e->request_gap = e->request_gap ? (3 * e->request_gap + gap) / 4 : gap;
        }
        e->last_request = arrived;
        lane->incoming[slot].arrived = arrived;
        lane->incoming[slot].verify_ns = verified - arrived;
        lane->incoming[slot].needs_worker = false;
        return service_ready(e);
    }

    for (unsigned i = 0; i < lane_slots; i++) {
        struct pending *pending = &lane->pending[i];
        if (pending->id != frame->id) continue;
        const struct frame *request = &pending->call;
        if (pending->received || request->scope != frame->scope || request->op != frame->op ||
            request->handle != frame->handle || request->requested != frame->requested ||
            frame->length > request->requested || (frame->error && frame->length) ||
            (request->op == op_write && frame->length)) return false;
        pending->received = true;
        pending->receive_slot = slot;
        pending->size = frame->length;
        pending->error = frame->error;
        pending->arrived = verified;
        pending->timings.exchange_ns = arrived - pending->sent;
        pending->timings.service_ns = frame->service_ns;
        pending->timings.read_ns = frame->read_ns;
        pending->timings.verify_ns = verified - arrived;
        pending->timings.remote_verify_ns = frame->verify_ns;
        pending->timings.requester_wakes = lane->wakes - pending->wakes;
        if (pending->destination) {
            if (frame->length) memcpy(pending->destination, frame + 1, frame->length);
            pending->arrived = now();
            pending->timings.copy_ns = pending->arrived - verified;
            if (!repost(lane, slot)) return false;
        }
        if (pending->waiting) e->notify(e);
        return true;
    }
    return false;
}

static bool poll_lanes(struct engine *e)
{
    bool active = false;
    for (unsigned i = 0; i < lane_count; i++) {
        struct lane *lane = &e->lanes[i];
        struct ibv_wc wc[lane_slots];
        int count = ibv_poll_cq(lane->cq, lane_slots, wc);
        if (count < 0) { fail(e, EIO); return false; }
        for (int j = 0; j < count; j++) {
            unsigned slot = wc[j].wr_id;
            if (slot >= wire_slots || wc[j].status != IBV_WC_SUCCESS) { fail(e, ENOTCONN); return false; }
            active = true;
            if (wc[j].opcode == IBV_WC_SEND) {
                lane->send[slot].used = false;
                if (slot < lane_slots) {
                    lane->pending[slot].sent_done = true;
                    release_pending(&lane->pending[slot]);
                }
            } else if (wc[j].opcode != IBV_WC_RECV || !receive_frame(e, i, slot, wc[j].byte_len)) {
                fail(e, EBADMSG);
                return false;
            }
        }
    }
    if (!service_ready(e)) fail(e, EIO);
    return active;
}

void link_poll_locked(struct engine *e)
{
    if (e->ready && !atomic_load(&e->stopping)) poll_lanes(e);
}

// The JavaScript thread watches a lane's completion channel beside the progress thread, so a completion that
// JavaScript must see wakes that thread directly and not through the progress thread. Either thread may take an
// event. Whichever does re-arms the queue, so the other never sleeps on a queue nobody armed.
void link_completion_ready(struct engine *e, unsigned index)
{
    if (!e->ready || atomic_load(&e->stopping)) return;
    struct lane *lane = &e->lanes[index];
    drain_cq(lane);
    poll_lanes(e);
    if (!lane->armed) {
        if (ibv_req_notify_cq(lane->cq, 0)) { fail(e, EIO); return; }
        lane->armed = true;
    }
    poll_lanes(e);
}

int link_completion_fd(struct engine *e, unsigned index)
{
    return e->ready && !atomic_load(&e->stopping) ? e->lanes[index].channel->fd : -1;
}

static bool arm(struct engine *e)
{
    for (unsigned i = 0; i < lane_count; i++) {
        struct lane *lane = &e->lanes[i];
        if (!lane->armed && ibv_req_notify_cq(lane->cq, 0)) return false;
        lane->armed = true;
    }
    return true;
}

static uint64_t reap_handles(struct engine *e, uint64_t time)
{
    uint64_t next = UINT64_MAX;
    for (unsigned i = 0; i < max_mounts; i++) {
        struct native_mount *mount = &e->mounts[i];
        if (!mount->scope || mount->root < 0) continue;
        const uint64_t end = mount_end(mount);
        if (end > time) {
            if (end < next) next = end;
            continue;
        }
        if (!mount->expired) {
            mount->expired = true;
            pthread_cond_broadcast(&e->disk_ready);
            for (struct handle *handle = mount->handles; handle; handle = handle->next) schedule_expiry(e, handle);
        }
        if (mount->handles) continue;
        bool live = false;
        for (unsigned j = 0; j < disk_workers; j++) {
            const struct read_work *work = &e->disk[j].work;
            if (work->mount == mount && (work->waiting || work->done)) { live = true; break; }
        }
        if (live) continue;
        close(mount->root);
        free(mount->path);
        mount->root = -1;
        mount->path = NULL;
        for (unsigned j = 0; j < max_directory_pages; j++) {
            if (e->pages[j].scope != mount->scope) continue;
            free_directory_page(&e->pages[j]);
        }
        if (mount->retiring) e->notify(e);
        if (mount->lock_owner) peer_locks_release_mount_ranges(mount->lock_owner);
    }
    while (e->expiry_count) {
        struct handle *handle = e->expiry[0];
        if (handle->reap_at > time) {
            if (handle->reap_at < next) next = handle->reap_at;
            break;
        }
        if (time < idle_handle_deadline(handle) && time < link_handle_end(handle)) {
            schedule_expiry(e, handle);
        } else if (handle->borrowed || disk_owns(e, handle)) {
            unschedule_expiry(e, handle);
            pthread_cond_broadcast(&e->disk_ready);
        } else {
            struct read_work *worker = idle_worker(e);
            if (!worker) break;
            unschedule_expiry(e, handle);
            *worker = (struct read_work){ .handle = handle, .fd = handle->fd, .waiting = true, .cleanup = true, .exclusive = true };
            pthread_cond_broadcast(&e->disk_ready);
        }
    }
    return next;
}

static uint64_t adaptive_tail(struct engine *e)
{
    uint64_t tail = e->request_gap * 5 / 4;
    if (tail < default_tail_us * 1000) return default_tail_us * 1000;
    if (tail > max_tail_us * 1000) return max_tail_us * 1000;
    return tail;
}

static void event_loop(struct engine *e)
{
    struct pollfd fds[1 + 2 * lane_count] = { { .fd = e->signal, .events = POLLIN } };
    for (unsigned i = 0; i < lane_count; i++) {
        fds[1 + i] = (struct pollfd){ .fd = e->lanes[i].channel->fd, .events = POLLIN };
        fds[1 + lane_count + i] = (struct pollfd){ .fd = e->lanes[i].events->fd, .events = POLLIN };
    }
    uint64_t requester_until = 0, reap_at = 0;
    while (!atomic_load(&e->stopping)) {
        pthread_mutex_lock(&e->lock);
        bool active = poll_lanes(e);
        uint64_t time = now();
        if (time >= reap_at) reap_at = reap_handles(e, time);
        if (active) requester_until = time + e->tail_ns;
        uint64_t tail = e->poll_policy == poll_adaptive_tail ? adaptive_tail(e) : e->tail_ns;
        bool polling = (e->poll_policy == poll_open_handles && e->descriptors) ||
            (e->last_request && time - e->last_request < tail) || time < requester_until;
        if (!polling) {
            if (!arm(e)) fail(e, EIO);
            else if (poll_lanes(e)) {
                requester_until = now() + e->tail_ns;
                pthread_mutex_unlock(&e->lock);
                continue;
            }
        }
        int wait = 0;
        if (!polling) {
            uint64_t wait_ms = reap_at == UINT64_MAX ? INT_MAX : (reap_at - time - 1) / 1000000 + 1;
            wait = reap_at == UINT64_MAX ? -1 : (int)(wait_ms > INT_MAX ? INT_MAX : wait_ms);
        }
        pthread_mutex_unlock(&e->lock);
        if (atomic_load(&e->stopping)) break;
        int ready = poll(fds, 1 + 2 * lane_count, wait);
        if (ready < 0) {
            if (errno == EINTR) continue;
            pthread_mutex_lock(&e->lock);
            fail(e, errno);
            pthread_mutex_unlock(&e->lock);
            break;
        }
        if (fds[0].revents) {
            uint64_t count;
            ssize_t received = read(e->signal, &count, sizeof(count));
            (void)received;
            reap_at = 0;
        }
        if (!ready) continue;
        pthread_mutex_lock(&e->lock);
        for (unsigned i = 0; i < lane_count; i++) {
            if (fds[1 + i].revents) {
                if (!polling) { e->lanes[i].wakes++; e->wakes++; }
                drain_cq(&e->lanes[i]);
            }
            if (fds[1 + lane_count + i].revents) {
                drain_cm(e->lanes[i].events);
                fail(e, ENOTCONN);
            }
        }
        pthread_mutex_unlock(&e->lock);
    }
}

void link_release(struct engine *e)
{
    for (unsigned i = 0; i < lane_count; i++) destroy_lane(&e->lanes[i]);
    drain_cm(e->events);
    if (e->listener) rdma_destroy_id(e->listener);
    if (e->events) rdma_destroy_event_channel(e->events);
    while (e->standalone_handles) close_handle(e, e->standalone_handles);
    for (unsigned i = 0; i < max_mounts; i++) {
        struct native_mount *mount = &e->mounts[i];
        while (mount->handles) close_handle(e, mount->handles);
        if (mount->scope && mount->root >= 0) {
            peer_locks_release_mount_ranges(mount->lock_owner);
            close(mount->root);
        }
        mount->root = -1;
        free(mount->path);
        mount->path = NULL;
    }
    while (e->opening) { e->opening--; link_release_file(); }
    free(e->expiry);
    e->expiry = NULL;
    e->expiry_capacity = 0;
    for (unsigned i = 0; i < max_directory_pages; i++) free_directory_page(&e->pages[i]);
    e->registered = 0;
    OPENSSL_cleanse(e->key, sizeof(e->key));
}

void *link_progress(void *opaque)
{
    struct engine *e = opaque;
    pthread_mutex_lock(&e->lock);
    e->tid = syscall(SYS_gettid);
    pthread_mutex_unlock(&e->lock);
    bool attached = e->server ? accept_lanes(e) : connect_lane(e, lane_small) && connect_lane(e, lane_bulk);
    int error = errno;
    pthread_mutex_lock(&e->lock);
    if (attached) {
        for (unsigned i = 0; i < disk_workers; i++) {
            struct disk_worker *worker = &e->disk[i];
            worker->owner = e;
            error = pthread_create(&worker->thread, NULL, disk_work, worker);
            if (error) { attached = false; break; }
            e->disk_started++;
        }
    }
    e->ready = attached;
    if (!attached) fail(e, error);
    e->notify(e);
    pthread_mutex_unlock(&e->lock);
    if (attached) event_loop(e);
    pthread_mutex_lock(&e->lock);
    link_stop(e);
    pthread_cond_broadcast(&e->disk_ready);
    pthread_mutex_unlock(&e->lock);
    for (unsigned i = 0; i < e->disk_started; i++) pthread_join(e->disk[i].thread, NULL);
    pthread_mutex_lock(&e->lock);
    while (e->borrowed) pthread_cond_wait(&e->disk_ready, &e->lock);
    link_release(e);
    e->closed = true;
    e->notify(e);
    pthread_mutex_unlock(&e->lock);
    return NULL;
}
