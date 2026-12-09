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
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>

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

static bool reserve_memory(size_t bytes)
{
    FILE *info = fopen("/proc/meminfo", "r");
    if (!info) return false;
    char line[256];
    unsigned long kib = 0;
    while (fgets(line, sizeof(line), info)) {
        if (sscanf(line, "MemAvailable: %lu kB", &kib) == 1) break;
    }
    fclose(info);
    return kib >= floor_mib * 1024ul + (bytes + 1023) / 1024;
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
    lane->stride = (sizeof(struct frame) + lane->capacity + 4095) & ~(size_t)4095;
    lane->bytes = 2 * wire_slots * lane->stride;
    if (!reserve_memory(lane->bytes)) { errno = ENOMEM; return false; }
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

static bool valid_lease(const struct handle *handle)
{
    return handle && now() < atomic_load(&handle->expires);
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

struct handle *link_handle(struct engine *e, uint32_t scope, uint32_t id)
{
    if (!id || !scope) return NULL;
    struct handle *handle = &e->handles[(id - 1) % max_handles];
    return handle->id == id && handle->scope == scope ? handle : NULL;
}

static bool disk_owns(struct engine *e, struct handle *handle)
{
    return (e->work.waiting || e->work.done) && e->work.handle == handle;
}

int link_borrow(struct engine *e, uint32_t scope, uint32_t id, int *fd)
{
    if (atomic_load(&e->stopping)) return ENOTCONN;
    struct handle *handle = link_handle(e, scope, id);
    if (!handle || (handle->fd < 0 && !handle->expired)) return EBADF;
    if (handle->borrowed || disk_owns(e, handle)) return EAGAIN;
    for (unsigned lane = 0; lane < lane_count; lane++) {
        for (unsigned slot = 0; slot < wire_slots; slot++) {
            if (!e->lanes[lane].incoming[slot].arrived) continue;
            const struct frame *queued = e->lanes[lane].receive[slot].message;
            if (queued->scope == scope && queued->handle == id) return EAGAIN;
        }
    }
    const struct lease_observation check = { now(), atomic_load(&handle->expires) };
    const bool admitted = check.time < check.deadline;
    record_admission(e, check, admitted);
    if (!admitted) return ETIMEDOUT;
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
    pthread_cond_signal(&e->disk_ready);
    link_wake(e);
    return true;
}

static void close_handle(struct engine *e, struct handle *handle)
{
    close(handle->fd);
    handle->fd = -1;
    e->descriptors--;
    if (handle->notify_retirement) {
        handle->notify_retirement = false;
        e->notify(e);
    }
}

static int write_file(const struct read_work *work, const struct frame *request)
{
    const uint8_t *bytes = (const void *)(request + 1);
    size_t done = 0;
    while (done < request->length) {
        ssize_t count = pwrite(work->fd, bytes + done, request->length - done, request->offset + done);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return count < 0 ? errno : EIO;
        done += count;
    }
    return 0;
}

static void *disk_work(void *opaque)
{
    struct engine *e = opaque;
    pthread_mutex_lock(&e->lock);
    for (;;) {
        while (!e->work.waiting && !atomic_load(&e->stopping)) pthread_cond_wait(&e->disk_ready, &e->lock);
        if (atomic_load(&e->stopping)) break;
        struct read_work work = e->work;
        while (work.handle->gate_read && valid_lease(work.handle) && !atomic_load(&e->stopping)) {
            pthread_cond_wait(&e->disk_ready, &e->lock);
        }
        if (atomic_load(&e->stopping)) break;
        struct lane *lane = &e->lanes[work.lane];
        struct frame *result = lane->send[work.send_slot].message;
        const struct frame *request = lane->receive[work.receive_slot].message;
        const struct lease_observation check = { now(), atomic_load(&work.handle->expires) };
        const bool admitted = check.time < check.deadline;
        record_admission(e, check, admitted);
        pthread_mutex_unlock(&e->lock);
        if (!admitted) {
            result->error = ETIMEDOUT;
        } else if (result->op == op_truncate) {
            if (ftruncate(work.fd, request->offset)) result->error = errno;
        } else if (result->op == op_write) {
            result->error = write_file(&work, request);
        } else {
            file_result(result, pread(work.fd, result + 1, request->requested, request->offset));
        }
        result->read_ns += now() - check.time;
        pthread_mutex_lock(&e->lock);
        e->work.done = true;
        e->work.waiting = false;
        link_wake(e);
    }
    pthread_mutex_unlock(&e->lock);
    return NULL;
}

static void enqueue_disk(struct engine *e, struct handle *handle, unsigned lane, unsigned tx, unsigned rx, uint64_t arrived)
{
    e->work = (struct read_work){ .lane = lane, .send_slot = tx, .receive_slot = rx, .fd = handle->fd,
        .handle = handle, .waiting = true, .received = arrived };
    e->disk_fallbacks++;
    pthread_cond_signal(&e->disk_ready);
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

int link_filesystem_reply(struct engine *e, unsigned rx, uint64_t id, const void *data, unsigned bytes, unsigned error)
{
    struct lane *lane = &e->lanes[lane_small];
    struct filesystem_work *work = &e->filesystem[rx];
    if (atomic_load(&e->stopping)) return ENOTCONN;
    if (!work->handed) return EINVAL;
    const struct frame *request = lane->receive[rx].message;
    if (request->id != id || bytes > request->requested) return EINVAL;
    unsigned tx = lane_slots;
    while (tx < wire_slots && lane->send[tx].used) tx++;
    if (tx == wire_slots) return EAGAIN;
    struct frame *result = lane->send[tx].message;
    *result = (struct frame){ .id = id, .scope = request->scope, .handle = request->handle, .op = op_filesystem,
        .direction = reply, .requested = request->requested, .length = bytes, .error = error };
    lane->send[tx].synthetic = false;
    if (bytes) memcpy(result + 1, data, bytes);
    uint64_t arrived = work->arrived;
    *work = (struct filesystem_work){ 0 };
    if (!finish_reply(e, lane_small, tx, rx, arrived)) {
        fail(e, EIO);
        return EIO;
    }
    return 0;
}

static bool service(struct engine *e, unsigned index, unsigned tx, unsigned rx, uint64_t arrived, uint64_t verify_ns)
{
    struct lane *lane = &e->lanes[index];
    struct frame *request = lane->receive[rx].message, *result = lane->send[tx].message;
    const uint32_t scope = request->scope, handle_id = request->handle;
    *result = (struct frame){ .id = request->id, .scope = scope, .handle = handle_id, .op = request->op,
        .direction = reply, .verify_ns = verify_ns, .requested = request->requested };
    if (request->op == op_echo && !scope && !handle_id) {
        struct slot *slot = &lane->send[tx];
        if (!slot->synthetic) {
            memset(result + 1, 0x53, lane->capacity);
            slot->synthetic = true;
        }
        result->length = request->requested;
    } else {
        struct handle *handle = link_handle(e, scope, handle_id);
        const struct lease_observation check = { now(), handle ? atomic_load(&handle->expires) : 0 };
        if (!handle || (handle->fd < 0 && !handle->expired)) {
            result->error = EBADF;
        } else if (check.time >= check.deadline) {
            record_admission(e, check, false);
            result->error = ETIMEDOUT;
        } else if (request->op == op_close) {
            record_admission(e, check, true);
            close_handle(e, handle);
        } else if (request->op == op_truncate || request->op == op_write) {
            if (handle->writable) { enqueue_disk(e, handle, index, tx, rx, arrived); return true; }
            result->error = EACCES;
        } else if (request->op == op_read) {
            lane->send[tx].synthetic = false;
            if (handle->gate_read) { enqueue_disk(e, handle, index, tx, rx, arrived); return true; }
            struct iovec iov = { .iov_base = result + 1, .iov_len = request->requested };
            ssize_t bytes = preadv2(handle->fd, &iov, 1, request->offset, RWF_NOWAIT);
            result->read_ns = now() - check.time;
            if (bytes < 0 && (errno == EAGAIN || errno == EOPNOTSUPP || errno == ENOSYS || errno == EINVAL)) {
                if (errno == EAGAIN) e->uncached_nowait++;
                else e->unsupported_nowait++;
                enqueue_disk(e, handle, index, tx, rx, arrived);
                return true;
            }
            record_admission(e, check, true);
            file_result(result, bytes);
        } else {
            result->error = EINVAL;
        }
    }
    return finish_reply(e, index, tx, rx, arrived);
}

/* Received requests remain in registered slots until the single file owner has
 * ordered them. The disk worker only runs the one operation the owner lent it. */
static bool service_ready(struct engine *e)
{
    if (e->work.waiting) return true;
    if (e->work.done) {
        struct read_work work = e->work;
        e->work.done = false;
        if (!finish_reply(e, work.lane, work.send_slot, work.receive_slot, work.received)) return false;
    }
    for (;;) {
        uint64_t oldest = UINT64_MAX;
        unsigned index = 0, tx = 0, rx = 0;
        for (unsigned i = 0; i < lane_count; i++) {
            struct lane *lane = &e->lanes[i];
            unsigned send = lane_slots;
            while (send < wire_slots && lane->send[send].used) send++;
            for (unsigned j = 0; j < wire_slots; j++) {
                uint64_t arrived = lane->incoming[j].arrived;
                if (arrived && arrived < oldest) {
                    const struct frame *queued = lane->receive[j].message;
                    struct handle *handle = link_handle(e, queued->scope, queued->handle);
                    if (handle && handle->borrowed) continue;
                    oldest = arrived;
                    index = i;
                    tx = send;
                    rx = j;
                }
            }
        }
        if (oldest == UINT64_MAX || tx == wire_slots) return true;
        uint64_t verify = e->lanes[index].incoming[rx].verify_ns;
        e->lanes[index].incoming[rx].arrived = 0;
        if (!service(e, index, tx, rx, oldest, verify)) return false;
        if (e->work.waiting) return true;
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
        if (frame->op == op_filesystem) {
            if (index != lane_small || frame->id != frame->seq || frame->error ||
                !frame->scope || (frame->scope >= 0x80000000u) == e->server || frame->offset || frame->requested != small_bytes ||
                (!!frame->handle != !frame->length)) return false;
            e->last_request = arrived;
            e->filesystem[slot].arrived = arrived;
            e->notify(e);
            return true;
        }
        if (frame->id != frame->seq || frame->requested > lane->capacity ||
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
    for (unsigned i = 0; i < max_handles; i++) {
        struct handle *handle = &e->handles[i];
        if (handle->fd < 0 || handle->borrowed) continue;
        uint64_t expires = atomic_load(&handle->expires);
        if (time >= expires) {
            if (disk_owns(e, handle)) {
                pthread_cond_signal(&e->disk_ready);
                continue;
            }
            handle->expired = true;
            close_handle(e, handle);
        } else if (expires < next) {
            next = expires;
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
    for (unsigned i = 0; i < max_handles; i++) {
        if (e->handles[i].fd >= 0) close_handle(e, &e->handles[i]);
    }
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
        error = pthread_create(&e->disk_thread, NULL, disk_work, e);
        attached = !error;
        e->disk_started = attached;
    }
    e->ready = attached;
    if (!attached) fail(e, error);
    e->notify(e);
    pthread_mutex_unlock(&e->lock);
    if (attached) event_loop(e);
    pthread_mutex_lock(&e->lock);
    link_stop(e);
    pthread_cond_signal(&e->disk_ready);
    pthread_mutex_unlock(&e->lock);
    if (e->disk_started) pthread_join(e->disk_thread, NULL);
    pthread_mutex_lock(&e->lock);
    while (e->borrowed) pthread_cond_wait(&e->disk_ready, &e->lock);
    link_release(e);
    e->closed = true;
    e->notify(e);
    pthread_mutex_unlock(&e->lock);
    return NULL;
}
