#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <infiniband/verbs.h>
#include "verbs-common.h"
#include <linux/magic.h>
#include <poll.h>
#include <pthread.h>
#include <rdma/rdma_cma.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <time.h>
#include <unistd.h>

enum {
    digest_bytes = 32, tag_bytes = 16, max_links = 2, queues_per_link = 4, max_lanes = max_links * queues_per_link,
    message_bytes = 1 << 20, chunk_bytes = 8 << 20,
    depth = 32, lane_overhead_bytes = 1 << 20, setup_ms = 15000, io_ms = 15000,
    probe_wait_ms = 60, unavailable = 75
};
_Static_assert(chunk_bytes % message_bytes == 0, "a message never spans a chunk");

struct link {
    struct sockaddr_in local, peer;
    struct rdma_cm_id *listener;
};

struct session {
    bool receiver, probe;
    size_t bytes;
    uint64_t probe_ns;
    unsigned links, lanes, raw_bytes, raw_reads;
    uint8_t *mapping;
    size_t mapped;
    int file;
    uint8_t secret[digest_bytes], archive[digest_bytes], data_key[digest_bytes];
    struct link link[max_links];
    atomic_bool failed, progress;
    atomic_uint ready;
    atomic_uint_fast64_t start;
};

struct lane {
    struct session *session;
    unsigned index;
    uint8_t *base;
    size_t registered, first, bytes;
    unsigned slots;
    uint64_t owner[depth];
    struct rdma_cm_id *id;
    struct rdma_event_channel *events;
    struct ibv_cq *cq;
    struct ibv_mr *data, *control;
    uint8_t proof[digest_bytes], ack;
    pthread_t thread;
    bool started;
};

struct credential {
    uint8_t lane;
    uint8_t mac[digest_bytes];
};

static uint64_t deadline(unsigned ms)
{
    return now() + (uint64_t)ms * 1000000;
}

static size_t smaller(size_t a, size_t b)
{
    return a < b ? a : b;
}

static void fail(struct session *s, const char *message)
{
    if (!atomic_exchange(&s->failed, true)) fprintf(stderr, "fabric-rdma: %s\n", message);
}

static bool hex(const char *text, uint8_t out[digest_bytes])
{
    if (strlen(text) != 2 * digest_bytes || strspn(text, "0123456789abcdef") != 2 * digest_bytes) return false;
    for (unsigned i = 0; i < digest_bytes; i++) {
        char pair[] = { text[2 * i], text[2 * i + 1], 0 };
        out[i] = strtoul(pair, NULL, 16);
    }
    return true;
}

static bool authenticate(struct session *s, unsigned index, struct credential *value)
{
    uint8_t label[] = { 'c', 'o', 'n', 'n', 'e', 'c', 't', index };
    value->lane = index;
    return HMAC(EVP_sha256(), s->secret, digest_bytes, label, sizeof(label), value->mac, NULL) != NULL;
}

/* Bind only to IPv4 RoCE v2 GIDs on ports that an unprivileged process can open. */
static int show_devices(void)
{
    int count;
    struct ibv_device **devices = ibv_get_device_list(&count);
    if (!devices) return unavailable;
    bool found = false;
    for (int index = 0; index < count; index++) {
        struct ibv_context *context = ibv_open_device(devices[index]);
        if (!context) continue;
        struct ibv_device_attr device;
        if (!ibv_query_device(context, &device)) {
            for (unsigned port = 1; port <= device.phys_port_cnt; port++) {
                struct ibv_port_attr info;
                if (ibv_query_port(context, port, &info) || info.state != IBV_PORT_ACTIVE) continue;
                for (int i = 0; i < info.gid_tbl_len; i++) {
                    struct ibv_gid_entry entry;
                    if (ibv_query_gid_ex(context, port, i, &entry, 0) || entry.gid_type != IBV_GID_TYPE_ROCE_V2) continue;
                    struct in6_addr address;
                    memcpy(&address, entry.gid.raw, sizeof(address));
                    if (!IN6_IS_ADDR_V4MAPPED(&address)) continue;
                    char ipv4[INET_ADDRSTRLEN];
                    if (inet_ntop(AF_INET, &address.s6_addr[12], ipv4, sizeof(ipv4))) {
                        printf("%s %s\n", ipv4, ibv_get_device_name(devices[index]));
                        found = true;
                    }
                }
            }
        }
        ibv_close_device(context);
    }
    ibv_free_device_list(devices);
    return found ? 0 : unavailable;
}

static bool memory_available(size_t bytes, unsigned long floor_mib)
{
    FILE *info = fopen("/proc/meminfo", "r");
    if (!info) return false;
    unsigned long kib = 0;
    char *line = NULL;
    size_t capacity = 0;
    while (getline(&line, &capacity, info) >= 0) {
        if (sscanf(line, "MemAvailable: %lu kB", &kib) == 1) break;
    }
    free(line);
    fclose(info);
    return kib / 1024 > floor_mib && bytes / 1024 <= kib - floor_mib * 1024;
}

static bool on_memory_filesystem(int file)
{
    struct statfs backing;
    return fstatfs(file, &backing) || backing.f_type == TMPFS_MAGIC || backing.f_type == RAMFS_MAGIC ||
        backing.f_type == HUGETLBFS_MAGIC;
}

static bool open_source(struct session *s, const char *path)
{
    struct stat info;
    s->file = open(path, O_RDONLY | O_CLOEXEC);
    return s->file >= 0 && !fstat(s->file, &info) && S_ISREG(info.st_mode) && (uint64_t)info.st_size == s->bytes;
}

static bool preallocate_destination(struct session *s, int fd)
{
    struct stat info;
    s->file = fd;
    return !fstat(fd, &info) && S_ISREG(info.st_mode) && !info.st_size && !on_memory_filesystem(fd) &&
        !fallocate(fd, 0, 0, (off_t)s->bytes);
}

static bool write_all(int file, const uint8_t *bytes, size_t length, off_t offset)
{
    while (length) {
        ssize_t n = pwrite(file, bytes, length, offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        bytes += n, length -= n, offset += n;
    }
    return true;
}

static bool read_all(int file, uint8_t *bytes, size_t length, off_t offset)
{
    while (length) {
        ssize_t n = pread(file, bytes, length, offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        bytes += n, length -= n, offset += n;
    }
    return true;
}

static bool wait_cm(struct rdma_event_channel *events, struct session *s, struct rdma_cm_event **event, uint64_t until)
{
    struct pollfd fd = { .fd = events->fd, .events = POLLIN };
    while (!atomic_load(&s->failed) && now() < until) {
        int ready = poll(&fd, 1, 10);
        if (ready > 0) return !rdma_get_cm_event(events, event);
        if (ready < 0 && errno != EINTR) break;
    }
    return false;
}

static bool expect_cm(struct lane *lane, enum rdma_cm_event_type expected)
{
    struct rdma_cm_event *event;
    if (!wait_cm(lane->events, lane->session, &event, deadline(lane->session->probe ? probe_wait_ms : setup_ms))) return false;
    bool matched = event->event == expected && event->status == 0;
    rdma_ack_cm_event(event);
    return matched;
}

static bool uses_rocev2(struct lane *lane)
{
    struct ibv_qp_attr current;
    struct ibv_qp_init_attr initial;
    struct ibv_gid_entry gid;
    if (ibv_query_qp(lane->id->qp, &current, IBV_QP_AV, &initial) || !current.ah_attr.is_global ||
        ibv_query_gid_ex(lane->id->verbs, current.ah_attr.port_num, current.ah_attr.grh.sgid_index, &gid, 0) ||
        gid.gid_type != IBV_GID_TYPE_ROCE_V2) return false;
    return !memcmp(gid.gid.raw + 12, &lane->session->link[lane->index % lane->session->links].local.sin_addr, 4);
}

static bool setup_queue(struct lane *lane)
{
    struct rdma_cm_id *id = lane->id;
    lane->cq = ibv_create_cq(id->verbs, 2 * depth + 4, NULL, NULL, 0);
    if (!lane->cq) { perror("ibv_create_cq"); return false; }
    struct ibv_qp_init_attr queue = {
        .send_cq = lane->cq, .recv_cq = lane->cq, .qp_type = IBV_QPT_RC,
        .cap = { .max_send_wr = depth + 1, .max_recv_wr = depth + 1, .max_send_sge = 1, .max_recv_sge = 1 }
    };
    if (rdma_create_qp(id, NULL, &queue)) { perror("rdma_create_qp"); return false; }
    /* Populate avoids serial faults inside ibv_reg_mr. Write access pins the lane's own pages, never a shared zero page. */
    (void)madvise(lane->base, lane->registered, MADV_HUGEPAGE);
    if (madvise(lane->base, lane->registered, MADV_POPULATE_WRITE) && errno != EINVAL) { perror("madvise populate"); return false; }
    int access = IBV_ACCESS_LOCAL_WRITE |
        (lane->session->receiver && !lane->session->raw_bytes ? IBV_ACCESS_RELAXED_ORDERING : 0);
    lane->data = ibv_reg_mr(id->pd, lane->base, lane->registered, access);
    if (!lane->data) { perror("ibv_reg_mr data"); return false; }
    if (lane->session->raw_bytes) return true;
    lane->control = ibv_reg_mr(id->pd, lane->proof, sizeof(lane->proof) + sizeof(lane->ack), IBV_ACCESS_LOCAL_WRITE);
    if (!lane->control) perror("ibv_reg_mr control");
    return lane->control != NULL;
}

static bool receive(struct lane *lane, void *address, uint32_t length, uint32_t key, uint64_t tag)
{
    return post_receive(lane->id->qp, address, length, key, tag);
}

static bool post_send(struct lane *lane, void *address, uint32_t length, uint32_t key, uint64_t tag, bool signaled)
{
    return post_message(lane->id->qp, address, length, key, tag, signaled);
}

static int completions(struct lane *lane, struct ibv_wc *wc, unsigned count)
{
    uint64_t until = deadline(lane->session->probe ? probe_wait_ms : io_ms);
    while (!atomic_load(&lane->session->failed)) {
        int n = ibv_poll_cq(lane->cq, count, wc);
        if (n != 0) return n;
        if (now() >= until) break;
    }
    return -1;
}

/* GMAC authenticates each chunk without encrypting it. The TLS secret and archive
 * identity derive the data key. Each (lane, chunk) has a unique nonce under that key. */
struct chunk_digests {
    EVP_CIPHER_CTX *cipher;
    uint8_t *tags;
    size_t size, offset;
};

static bool open_digests(struct lane *lane, struct chunk_digests *digests)
{
    size_t chunks = (lane->bytes + chunk_bytes - 1) / chunk_bytes;
    digests->size = 1 + chunks * tag_bytes;
    digests->tags = malloc(digests->size);
    digests->cipher = EVP_CIPHER_CTX_new();
    if (!digests->tags || !digests->cipher) return false;
    digests->tags[0] = lane->index;
    return true;
}

static bool digest_next(struct lane *lane, struct chunk_digests *digests, const uint8_t *bytes, size_t length)
{
    size_t chunk = digests->offset / chunk_bytes;
    int written;
    uint8_t unused[16];
    if (digests->offset % chunk_bytes == 0) {
        uint8_t nonce[12] = { lane->index };
        for (unsigned i = 0; i < 8; i++) nonce[11 - i] = chunk >> (i * 8);
        if (!EVP_EncryptInit_ex(digests->cipher, EVP_aes_256_gcm(), NULL, lane->session->data_key, nonce)) return false;
    }
    if (!EVP_EncryptUpdate(digests->cipher, NULL, &written, bytes, length)) return false;
    digests->offset += length;
    if (digests->offset % chunk_bytes && digests->offset != lane->bytes) return true;
    return EVP_EncryptFinal_ex(digests->cipher, unused, &written) &&
        EVP_CIPHER_CTX_ctrl(digests->cipher, EVP_CTRL_GCM_GET_TAG, tag_bytes, digests->tags + 1 + chunk * tag_bytes);
}

static bool digest_proof(struct lane *lane, struct chunk_digests *digests, uint8_t proof[digest_bytes])
{
    return digests->offset == lane->bytes &&
        HMAC(EVP_sha256(), lane->session->secret, digest_bytes, digests->tags, digests->size, proof, NULL) != NULL;
}

static void close_digests(struct chunk_digests *digests)
{
    EVP_CIPHER_CTX_free(digests->cipher);
    free(digests->tags);
}

static size_t message_length(struct lane *lane, size_t index)
{
    return smaller(message_bytes, lane->bytes - index * message_bytes);
}

static uint8_t *ring_slot(struct lane *lane, size_t message)
{
    return lane->base + (message % lane->slots) * message_bytes;
}

static bool claim_slot(struct lane *lane, size_t message)
{
    uint64_t *owner = &lane->owner[message % lane->slots];
    if (*owner) {
        fail(lane->session, "ring slot reused while posted");
        return false;
    }
    *owner = message + 1;
    return true;
}

static void release_slot(struct lane *lane, size_t message)
{
    lane->owner[message % lane->slots] = 0;
}

static bool start_writeback(int file, off_t offset, size_t length)
{
    return !sync_file_range(file, offset, length, SYNC_FILE_RANGE_WRITE);
}

static bool finish_writeback(int file, off_t offset, size_t length)
{
    return !sync_file_range(file, offset, length, SYNC_FILE_RANGE_WAIT_BEFORE | SYNC_FILE_RANGE_WRITE | SYNC_FILE_RANGE_WAIT_AFTER);
}

static bool bound_dirty(struct lane *lane, size_t written)
{
    int file = lane->session->file;
    size_t current_chunk = (written - 1) / chunk_bytes * chunk_bytes;
    if (!start_writeback(file, lane->first + current_chunk, written - current_chunk)) return false;
    return current_chunk < chunk_bytes || finish_writeback(file, lane->first + current_chunk - chunk_bytes, chunk_bytes);
}

static bool receive_next(struct lane *lane, size_t next, size_t messages)
{
    if (next == messages) return receive(lane, lane->proof, sizeof(lane->proof), lane->control->lkey, next);
    return claim_slot(lane, next) &&
        receive(lane, ring_slot(lane, next), message_length(lane, next), lane->data->lkey, next);
}

static bool receive_payload(struct lane *lane, size_t posted, size_t messages, struct chunk_digests *digests)
{
    struct ibv_wc wc[depth];
    size_t done = 0;
    while (done <= messages) {
        int count = completions(lane, wc, depth);
        if (count < 0) return false;
        for (int i = 0; i < count; i++, done++) {
            size_t length = done == messages ? sizeof(lane->proof) : message_length(lane, done);
            if (wc[i].status != IBV_WC_SUCCESS || wc[i].opcode != IBV_WC_RECV) return false;
            if (done == 0) atomic_store(&lane->session->progress, true);
            if (wc[i].wr_id != done || wc[i].byte_len != length) return false;
            if (done < messages) {
                if (!digest_next(lane, digests, ring_slot(lane, done), length)) return false;
                if (!write_all(lane->session->file, ring_slot(lane, done), length, lane->first + done * message_bytes) ||
                    ((digests->offset % chunk_bytes == 0 || digests->offset == lane->bytes) && !bound_dirty(lane, digests->offset))) {
                    fail(lane->session, "could not write the destination file");
                    return false;
                }
                release_slot(lane, done);
            }
            if (posted <= messages && !receive_next(lane, posted++, messages)) return false;
        }
    }
    return true;
}

static bool sent(struct lane *lane, uint64_t tag)
{
    struct ibv_wc wc;
    return completions(lane, &wc, 1) == 1 && wc.status == IBV_WC_SUCCESS && wc.opcode == IBV_WC_SEND && wc.wr_id == tag;
}

static size_t sends_confirmed_before(const struct lane *lane, size_t index, size_t messages)
{
    if (index == messages) return messages;
    bool slot_was_used = index >= lane->slots;
    return slot_was_used ? index - lane->slots + 1 : 0;
}

static bool send_payload(struct lane *lane, size_t messages, struct chunk_digests *digests)
{
    struct session *s = lane->session;
    size_t confirmed = 0;
    for (size_t index = 0; index <= messages; index++) {
        size_t needed = sends_confirmed_before(lane, index, messages);
        while (confirmed < needed) {
            size_t signaled = smaller((confirmed / (depth / 2) + 1) * (depth / 2), messages) - 1;
            if (!sent(lane, signaled)) return false;
            for (; confirmed <= signaled; confirmed++) release_slot(lane, confirmed);
        }
        if (index == messages) break;
        size_t length = message_length(lane, index);
        uint8_t *slot = ring_slot(lane, index);
        if (!claim_slot(lane, index)) return false;
        if (!read_all(s->file, slot, length, lane->first + index * message_bytes)) {
            fail(s, "the source file is unreadable or shorter than announced");
            return false;
        }
        bool signaled = (index + 1) % (depth / 2) == 0 || index + 1 == messages;
        if (!digest_next(lane, digests, slot, length) ||
            !post_send(lane, slot, length, lane->data->lkey, index, signaled)) return false;
    }
    return true;
}

static void *receive_lane(void *opaque)
{
    struct lane *lane = opaque;
    struct session *s = lane->session;
    struct rdma_conn_param params = { .retry_count = 7, .rnr_retry_count = 7 };
    size_t messages = (lane->bytes + message_bytes - 1) / message_bytes;
    size_t posted = smaller(depth, messages + 1);
    if (!setup_queue(lane)) {
        fail(s, "could not register receiver memory and queue");
        return NULL;
    }
    for (size_t index = 0; index < posted; index++) {
        if (!receive_next(lane, index, messages)) {
            fail(s, "could not post receive buffers");
            return NULL;
        }
    }
    if (rdma_accept(lane->id, &params) || !expect_cm(lane, RDMA_CM_EVENT_ESTABLISHED) || !uses_rocev2(lane)) {
        fail(s, "could not accept a RoCEv2 queue pair");
        return NULL;
    }
    struct chunk_digests digests = { 0 };
    uint8_t proof[digest_bytes];
    bool complete = open_digests(lane, &digests) && receive_payload(lane, posted, messages, &digests) &&
        digest_proof(lane, &digests, proof);
    close_digests(&digests);
    if (!complete) {
        fail(s, "RDMA receive interrupted or wrong message length");
        return NULL;
    }
    bool verified = CRYPTO_memcmp(lane->proof, proof, sizeof(lane->proof)) == 0;
    lane->ack = verified && !fdatasync(s->file);
    bool acknowledged = post_send(lane, &lane->ack, 1, lane->control->lkey, 0, true) && sent(lane, 0);
    if (!verified) fail(s, "RDMA chunk digest mismatch");
    else if (!lane->ack) fail(s, "could not sync the verified stripe to disk");
    else if (!acknowledged) fail(s, "could not acknowledge verified stripe");
    return NULL;
}

static bool prepare_bulk_sender(struct lane *lane)
{
    return receive(lane, &lane->ack, 1, lane->control->lkey, 0);
}

static bool connect_lane(struct lane *lane, bool (*prepare)(struct lane *))
{
    struct session *s = lane->session;
    struct link *link = &s->link[lane->index % s->links];
    lane->events = rdma_create_event_channel();
    if (!lane->events || rdma_create_id(lane->events, &lane->id, NULL, RDMA_PS_TCP)) return false;
    if (rdma_resolve_addr(lane->id, (struct sockaddr *)&link->local, (struct sockaddr *)&link->peer, 2000) ||
        !expect_cm(lane, RDMA_CM_EVENT_ADDR_RESOLVED) || rdma_resolve_route(lane->id, 2000) ||
        !expect_cm(lane, RDMA_CM_EVENT_ROUTE_RESOLVED) || !setup_queue(lane)) return false;
    struct credential auth;
    if (!authenticate(s, lane->index, &auth) || !prepare(lane)) return false;
    struct rdma_conn_param params = { .private_data = &auth, .private_data_len = sizeof(auth), .retry_count = 7, .rnr_retry_count = 7 };
    return !rdma_connect(lane->id, &params) && expect_cm(lane, RDMA_CM_EVENT_ESTABLISHED) && uses_rocev2(lane);
}

static void *send_lane(void *opaque)
{
    struct lane *lane = opaque;
    struct session *s = lane->session;
    if (!connect_lane(lane, prepare_bulk_sender)) {
        fail(s, "could not connect and register sending queue");
        return NULL;
    }
    if (atomic_fetch_add(&s->ready, 1) + 1 == s->lanes) atomic_store(&s->start, now());
    while (!atomic_load(&s->start) && !atomic_load(&s->failed)) {
        const struct timespec pause = { .tv_nsec = 50000 };
        nanosleep(&pause, NULL);
    }
    if (atomic_load(&s->failed)) return NULL;
    atomic_store(&s->progress, true);
    size_t messages = (lane->bytes + message_bytes - 1) / message_bytes;
    struct chunk_digests digests = { 0 };
    bool complete = open_digests(lane, &digests) && send_payload(lane, messages, &digests) &&
        digest_proof(lane, &digests, lane->proof);
    close_digests(&digests);
    if (!complete) {
        fail(s, "RDMA send interrupted");
        return NULL;
    }
    if (!post_send(lane, lane->proof, sizeof(lane->proof), lane->control->lkey, messages, true)) {
        fail(s, "could not send the chunk digests");
        return NULL;
    }
    /* The final SEND and the receiver's verified ACK may complete in either order. */
    bool proof = false, ack = false;
    for (unsigned i = 0; i < 2; i++) {
        struct ibv_wc wc;
        if (completions(lane, &wc, 1) != 1 || wc.status != IBV_WC_SUCCESS) break;
        if (wc.opcode == IBV_WC_SEND && wc.wr_id == messages) proof = true;
        if (wc.opcode == IBV_WC_RECV && wc.byte_len == 1 && lane->ack == 1) ack = true;
    }
    if (!proof || !ack) fail(s, "receiver did not acknowledge verified stripe");
    return NULL;
}

static void drain_events(struct rdma_event_channel *events)
{
    if (!events) return;
    struct pollfd fd = { .fd = events->fd, .events = POLLIN };
    struct rdma_cm_event *event;
    while (poll(&fd, 1, 0) > 0 && !rdma_get_cm_event(events, &event)) {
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
    if (lane->data) ibv_dereg_mr(lane->data);
    if (lane->control) ibv_dereg_mr(lane->control);
    if (lane->cq) ibv_destroy_cq(lane->cq);
    drain_events(lane->events);
    if (lane->id) rdma_destroy_id(lane->id);
    if (lane->events) rdma_destroy_event_channel(lane->events);
}

static bool listen_links(struct session *s, struct rdma_event_channel *events)
{
    for (unsigned i = 0; i < s->links; i++) {
        struct link *link = &s->link[i];
        if (rdma_create_id(events, &link->listener, link, RDMA_PS_TCP) ||
            rdma_bind_addr(link->listener, (struct sockaddr *)&link->local) ||
            rdma_listen(link->listener, max_lanes)) return false;
    }
    printf("READY");
    for (unsigned i = 0; i < s->links; i++) printf(" %u", ntohs(rdma_get_src_port(s->link[i].listener)));
    puts("");
    fflush(stdout);
    return true;
}

static struct rdma_cm_id *admit_lane(struct session *s, struct lane *lanes, struct rdma_cm_event *event, unsigned *index)
{
    if (event->event != RDMA_CM_EVENT_CONNECT_REQUEST) {
        rdma_ack_cm_event(event);
        return NULL;
    }
    struct credential auth = { .lane = max_lanes }, expected;
    struct rdma_cm_id *id = event->id;
    const struct sockaddr *peer = rdma_get_peer_addr(id);
    const struct link *link = event->listen_id->context;
    if (event->param.conn.private_data_len >= sizeof(auth)) memcpy(&auth, event->param.conn.private_data, sizeof(auth));
    rdma_ack_cm_event(event);
    if (auth.lane >= s->lanes || lanes[auth.lane].id || link != &s->link[auth.lane % s->links] ||
        !peer || peer->sa_family != AF_INET || (!s->probe && ((const struct sockaddr_in *)peer)->sin_addr.s_addr != link->peer.sin_addr.s_addr) ||
        !authenticate(s, auth.lane, &expected) || CRYPTO_memcmp(&auth, &expected, sizeof(auth))) {
        rdma_reject(id, NULL, 0);
        rdma_destroy_id(id);
        return NULL;
    }
    *index = auth.lane;
    return id;
}

static void accept_lanes(struct session *s, struct lane *lanes, struct rdma_event_channel *events,
    void *(*serve_lane)(void *))
{
    uint64_t until = deadline(setup_ms);
    for (unsigned accepted = 0; accepted < s->lanes;) {
        struct rdma_cm_event *event;
        if (!wait_cm(events, s, &event, until)) {
            fail(s, "timed out waiting for authenticated queue pairs");
            return;
        }
        unsigned index;
        struct rdma_cm_id *id = admit_lane(s, lanes, event, &index);
        if (!id) continue;
        struct lane *lane = &lanes[index];
        lane->id = id;
        lane->events = rdma_create_event_channel();
        if (!lane->events || rdma_migrate_id(id, lane->events) || pthread_create(&lane->thread, NULL, serve_lane, lane)) {
            fail(s, "could not start receiver queue");
            return;
        }
        lane->started = true;
        accepted++;
    }
}

static unsigned long long decimal(const char *text)
{
    if (!*text || strspn(text, "0123456789") != strlen(text)) return 0;
    errno = 0;
    unsigned long long number = strtoull(text, NULL, 10);
    return errno ? 0 : number;
}

static bool read_link(struct link *link, const char *local, const char *peer, const char *service, bool listener)
{
    unsigned long long port = decimal(service);
    if ((!port && (!listener || strcmp(service, "0"))) || port > UINT16_MAX ||
        !inet_pton(AF_INET, local, &link->local.sin_addr) || !inet_pton(AF_INET, peer, &link->peer.sin_addr)) return false;
    link->local.sin_family = link->peer.sin_family = AF_INET;
    link->peer.sin_port = htons(port);
    return true;
}

static bool read_secret(struct session *s, const uint8_t *context, size_t length)
{
    char key[2 * digest_bytes + 2];
    if (!fgets(key, sizeof(key), stdin)) return false;
    key[strcspn(key, "\n")] = 0;
    bool valid = hex(key, s->secret);
    OPENSSL_cleanse(key, sizeof(key));
    return valid && HMAC(EVP_sha256(), s->secret, digest_bytes, context, length, s->data_key, NULL);
}

static void destroy_listener(struct session *s, struct rdma_event_channel *events)
{
    if (!events) return;
    drain_events(events);
    for (unsigned index = 0; index < s->links; index++) {
        if (s->link[index].listener) rdma_destroy_id(s->link[index].listener);
    }
    rdma_destroy_event_channel(events);
}

static int run_channel(struct session *s, struct lane *lanes, void *(*request)(void *), void *(*serve)(void *))
{
    struct rdma_event_channel *events = NULL;
    if (s->receiver) {
        events = rdma_create_event_channel();
        if (events && listen_links(s, events)) accept_lanes(s, lanes, events, serve);
        else fail(s, "could not listen on the selected RDMA links");
        destroy_listener(s, events);
    } else {
        for (unsigned index = 0; index < s->lanes; index++) {
            struct lane *lane = &lanes[index];
            if (pthread_create(&lane->thread, NULL, request, lane)) {
                fail(s, "could not start sender queue");
                break;
            }
            lane->started = true;
        }
    }
    for (unsigned index = 0; index < s->lanes; index++) {
        if (lanes[index].started) pthread_join(lanes[index].thread, NULL);
    }
    uint64_t end = now();
    for (unsigned index = 0; index < s->lanes; index++) destroy_lane(&lanes[index]);
    munmap(s->mapping, s->mapped);
    OPENSSL_cleanse(s->secret, sizeof(s->secret));
    OPENSSL_cleanse(s->data_key, sizeof(s->data_key));
    if (atomic_load(&s->failed)) return atomic_load(&s->progress) ? 1 : unavailable;
    if (s->probe) printf("OK %llu\n", (unsigned long long)s->probe_ns);
    else printf("OK %llu\n", (unsigned long long)(s->receiver ? 0 : end - atomic_load(&s->start)));
    return 0;
}

static bool post_raw_receive(struct lane *lane)
{
    unsigned bytes = lane->session->receiver ? 1 : lane->session->raw_bytes;
    return receive(lane, lane->base, bytes, lane->data->lkey, 1);
}

static bool raw_completion(struct lane *lane, unsigned expected, bool receive_only)
{
    bool got_send = receive_only, got_receive = false;
    while (!got_send || !got_receive) {
        struct ibv_wc wc;
        if (completions(lane, &wc, 1) != 1 || wc.status != IBV_WC_SUCCESS) return false;
        if (wc.opcode == IBV_WC_RECV && wc.wr_id == 1 && !got_receive && wc.byte_len == expected) got_receive = true;
        else if (wc.opcode == IBV_WC_SEND && wc.wr_id == 0 && !got_send) got_send = true;
        else return false;
    }
    return true;
}

static void *serve_raw_pages(void *opaque)
{
    struct lane *lane = opaque;
    struct session *s = lane->session;
    struct rdma_conn_param params = { .retry_count = 7, .rnr_retry_count = 7 };
    uint8_t *payload = lane->base + s->raw_bytes;
    memset(payload, 0x53, s->raw_bytes);
    if (!setup_queue(lane) || !post_raw_receive(lane) || rdma_accept(lane->id, &params) ||
        !expect_cm(lane, RDMA_CM_EVENT_ESTABLISHED) || !uses_rocev2(lane) || !raw_completion(lane, 1, true)) {
        fail(s, "could not establish raw RoCEv2 page responder");
        return NULL;
    }
    for (unsigned i = 0; i < s->raw_reads; i++) {
        bool last = i + 1 == s->raw_reads;
        if (lane->base[0] != 1 || (!last && !post_raw_receive(lane)) ||
            !post_send(lane, payload, s->raw_bytes, lane->data->lkey, 0, true) ||
            !(last ? sent(lane, 0) : raw_completion(lane, 1, false))) {
            fail(s, "raw RoCEv2 page responder failed");
            break;
        }
    }
    return NULL;
}

static void *request_raw_pages(void *opaque)
{
    struct lane *lane = opaque;
    struct session *s = lane->session;
    if (!connect_lane(lane, post_raw_receive)) {
        fail(s, "could not establish raw RoCEv2 page requester");
        return NULL;
    }
    if (atomic_fetch_add(&s->ready, 1) + 1 == s->lanes) atomic_store(&s->start, now());
    uint64_t until = deadline(setup_ms);
    while (!atomic_load(&s->start) && !atomic_load(&s->failed) && now() < until) sched_yield();
    if (!atomic_load(&s->start)) { fail(s, "raw RoCEv2 page requesters did not become ready"); return NULL; }
    atomic_store(&s->progress, true);
    uint8_t *request = lane->base + s->raw_bytes;
    *request = 1;
    for (unsigned i = 0; i < s->raw_reads && !atomic_load(&s->failed); i++) {
        const uint64_t started = s->probe ? now() : 0;
        if (!post_send(lane, request, 1, lane->data->lkey, 0, true) ||
            !raw_completion(lane, s->raw_bytes, false) || lane->base[0] != 0x53 ||
            lane->base[s->raw_bytes - 1] != 0x53 ||
            (i + 1 < s->raw_reads && !post_raw_receive(lane))) {
            fail(s, "raw RoCEv2 page request failed");
            break;
        }
        if (s->probe) s->probe_ns += now() - started;
    }
    if (s->probe) s->probe_ns /= s->raw_reads;
    return NULL;
}

static int raw_pages(int argc, char **argv)
{
    const uint8_t context[] = "fabric raw page benchmark v1";
    struct session s = { .receiver = !strcmp(argv[1], "raw-listen"), .links = 1 };
    if (argc != 9) return 2;
    unsigned long long floor = decimal(argv[5]), bytes = decimal(argv[6]), reads = decimal(argv[7]), lanes = decimal(argv[8]);
    if (floor < 20 * 1024 || floor > UINT32_MAX || (bytes != 4096 && bytes != 2 * message_bytes) ||
        reads < 4 || reads > 256 || (lanes != 1 && lanes != 4) ||
        !read_link(&s.link[0], argv[2], argv[3], argv[4], s.receiver) ||
        !read_secret(&s, context, sizeof(context) - 1)) return 2;
    s.raw_bytes = bytes;
    s.raw_reads = reads;
    s.lanes = lanes;
    size_t slot = 2 * s.raw_bytes;
    s.bytes = s.mapped = slot * s.lanes;
    if (!memory_available(s.bytes, floor)) return unavailable;
    s.mapping = mmap(NULL, s.bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (s.mapping == MAP_FAILED) return unavailable;
    struct lane requests[queues_per_link] = { 0 };
    for (unsigned i = 0; i < s.lanes; i++) requests[i] = (struct lane) {
        .session = &s, .index = i, .base = s.mapping + slot * i, .registered = slot
    };
    return run_channel(&s, requests, request_raw_pages, serve_raw_pages);
}

static int probe(int argc, char **argv)
{
    const uint8_t context[] = "fabric RoCEv2 round trip";
    const bool listener = !strcmp(argv[1], "probe-listen");
    struct session s = { .receiver = listener, .probe = true, .links = 1, .lanes = 1, .raw_bytes = 1, .raw_reads = 4, .bytes = 4096, .mapped = 4096 };
    if (argc != (listener ? 4 : 6) ||
        !read_link(&s.link[0], argv[2], listener ? "0.0.0.0" : argv[3], listener ? "0" : argv[4], listener) ||
        !read_secret(&s, context, sizeof(context) - 1)) return 2;
    const char *floor_text = argv[listener ? 3 : 5];
    unsigned long long floor = decimal(floor_text);
    if ((!floor && strcmp(floor_text, "0")) || floor > UINT32_MAX || !memory_available(s.bytes, floor)) return unavailable;
    s.mapping = mmap(NULL, s.bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (s.mapping == MAP_FAILED) return unavailable;
    struct lane lane = { .session = &s, .base = s.mapping, .registered = s.bytes };
    if (!listener) return run_channel(&s, &lane, request_raw_pages, serve_raw_pages);
    struct rdma_event_channel *events = rdma_create_event_channel();
    if (events && listen_links(&s, events)) {
        struct rdma_cm_event *event;
        while (!rdma_get_cm_event(events, &event)) {
            unsigned index;
            struct rdma_cm_id *id = admit_lane(&s, &lane, event, &index);
            if (!id) continue;
            if (!memory_available(s.bytes, floor)) {
                rdma_reject(id, NULL, 0);
                rdma_destroy_id(id);
                continue;
            }
            lane.id = id;
            lane.events = rdma_create_event_channel();
            if (lane.events && !rdma_migrate_id(id, lane.events)) serve_raw_pages(&lane);
            else rdma_reject(id, NULL, 0);
            destroy_lane(&lane);
            lane = (struct lane) { .session = &s, .base = s.mapping, .registered = s.bytes };
            atomic_store(&s.failed, false);
        }
    }
    destroy_listener(&s, events);
    OPENSSL_cleanse(s.secret, sizeof(s.secret));
    munmap(s.mapping, s.bytes);
    return unavailable;
}

static size_t plan_pinned_rings(struct session *s, struct lane *lanes)
{
    size_t chunks = (s->bytes + chunk_bytes - 1) / chunk_bytes;
    s->lanes = smaller(chunks, s->links * queues_per_link);
    s->mapped = 0;
    for (unsigned index = 0; index < s->lanes; index++) {
        struct lane *lane = &lanes[index];
        size_t end = smaller((index + 1) * chunks / s->lanes * chunk_bytes, s->bytes);
        lane->session = s;
        lane->index = index;
        lane->first = index * chunks / s->lanes * chunk_bytes;
        lane->bytes = end - lane->first;
        lane->slots = smaller(depth, (lane->bytes + message_bytes - 1) / message_bytes);
        lane->registered = (size_t)lane->slots * message_bytes;
        s->mapped += lane->registered;
    }
    return s->mapped + (size_t)s->lanes * lane_overhead_bytes;
}

static int show_pinned_mib(const char *bytes, const char *links)
{
    struct session s = { .bytes = decimal(bytes), .links = decimal(links) };
    struct lane lanes[max_lanes] = { 0 };
    if ((!s.bytes && strcmp(bytes, "0")) || s.bytes > 64ULL << 30 || !s.links || s.links > max_links) return 2;
    printf("%zu\n", plan_pinned_rings(&s, lanes) >> 20);
    return 0;
}

int main(int argc, char **argv)
{
    if (argc == 2 && !strcmp(argv[1], "devices")) return show_devices();
    if (argc == 4 && !strcmp(argv[1], "pinned-mib")) return show_pinned_mib(argv[2], argv[3]);
    pid_t parent = getppid();
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != parent || parent == 1) return 1;
    if (argc >= 2 && (!strcmp(argv[1], "probe-listen") || !strcmp(argv[1], "probe-connect"))) return probe(argc, argv);
    if (argc >= 2 && (!strcmp(argv[1], "raw-listen") || !strcmp(argv[1], "raw-connect"))) return raw_pages(argc, argv);
    struct session s = { 0 };
    if (argc < 9 || (argc - 6) % 3 || (argc - 6) / 3 > max_links ||
        (strcmp(argv[1], "receive") && strcmp(argv[1], "send"))) return 2;
    s.receiver = !strcmp(argv[1], "receive");
    s.bytes = decimal(argv[3]);
    if (!s.bytes || s.bytes > 64ULL << 30 || !hex(argv[4], s.archive)) return 2;
    if (!read_secret(&s, s.archive, digest_bytes)) return 2;
    s.links = (argc - 6) / 3;
    for (unsigned index = 0; index < s.links; index++) {
        if (!read_link(&s.link[index], argv[6 + 3 * index], argv[7 + 3 * index], argv[8 + 3 * index], s.receiver)) return 2;
    }
    unsigned long long floor = decimal(argv[5]);
    if ((!floor && strcmp(argv[5], "0")) || floor > UINT32_MAX) return 2;
    struct lane lanes[max_lanes] = { 0 };
    size_t pinned = plan_pinned_rings(&s, lanes);
    if (!memory_available(pinned, floor) || !(s.receiver ? (!strcmp(argv[2], "3") && preallocate_destination(&s, 3)) : open_source(&s, argv[2]))) {
        fail(&s, "the file could not be opened on disk above the host memory floor");
        return unavailable;
    }
    s.mapping = mmap(NULL, s.mapped, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (s.mapping == MAP_FAILED) {
        fail(&s, "the transfer rings could not be allocated");
        return unavailable;
    }
    uint8_t *ring = s.mapping;
    for (unsigned index = 0; index < s.lanes; index++) {
        lanes[index].base = ring;
        ring += lanes[index].registered;
    }
    return run_channel(&s, lanes, send_lane, receive_lane);
}
