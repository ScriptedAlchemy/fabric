#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <infiniband/verbs.h>
#if __has_include(<openssl/evp.h>) && !defined(FABRIC_RDMA_OWN_OPENSSL_DECLARATIONS)
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#else
/*
 * A host can have OpenSSL 3's runtime library without its development package. These are the
 * declarations this file uses, as OpenSSL 3 publishes them, so the helper still builds there.
 */
#include <stddef.h>
typedef struct evp_md_st EVP_MD;
typedef struct evp_cipher_st EVP_CIPHER;
typedef struct evp_cipher_ctx_st EVP_CIPHER_CTX;
typedef struct engine_st ENGINE;
#define EVP_CTRL_GCM_GET_TAG 0x10
const EVP_MD *EVP_sha256(void);
const EVP_CIPHER *EVP_aes_256_gcm(void);
unsigned char *HMAC(const EVP_MD *md, const void *key, int key_len, const unsigned char *data, size_t data_len,
    unsigned char *out, unsigned int *out_len);
EVP_CIPHER_CTX *EVP_CIPHER_CTX_new(void);
void EVP_CIPHER_CTX_free(EVP_CIPHER_CTX *ctx);
int EVP_EncryptInit_ex(EVP_CIPHER_CTX *ctx, const EVP_CIPHER *cipher, ENGINE *engine, const unsigned char *key,
    const unsigned char *iv);
int EVP_EncryptUpdate(EVP_CIPHER_CTX *ctx, unsigned char *out, int *out_len, const unsigned char *in, int in_len);
int EVP_EncryptFinal_ex(EVP_CIPHER_CTX *ctx, unsigned char *out, int *out_len);
int EVP_CIPHER_CTX_ctrl(EVP_CIPHER_CTX *ctx, int type, int arg, void *ptr);
int CRYPTO_memcmp(const void *a, const void *b, size_t len);
void OPENSSL_cleanse(void *ptr, size_t len);
#endif
#include <poll.h>
#include <pthread.h>
#include <rdma/rdma_cma.h>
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
#include <time.h>
#include <unistd.h>

enum {
    digest_bytes = 32, tag_bytes = 16, max_links = 2, queues_per_link = 4, max_lanes = max_links * queues_per_link,
    message_bytes = 1 << 20, chunk_bytes = 8 << 20, depth = 32, setup_ms = 15000, io_ms = 15000,
    unavailable = 75
};

struct link {
    struct sockaddr_in local, peer;
    struct rdma_cm_id *listener;
};

struct session {
    bool receiver;
    size_t bytes;
    unsigned links, lanes;
    uint8_t *mapping;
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
    size_t bytes;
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

static uint64_t now(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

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
static int show_links(void)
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
                        puts(ipv4);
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

static bool map_file(struct session *s, const char *path)
{
    int file = open(path, s->receiver ? O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC : O_RDONLY | O_CLOEXEC, 0600);
    if (file < 0) return false;
    struct stat info;
    bool sized = s->receiver ? !ftruncate(file, (off_t)s->bytes)
                             : !fstat(file, &info) && S_ISREG(info.st_mode) && (uint64_t)info.st_size == s->bytes;
    if (sized) s->mapping = mmap(NULL, s->bytes, s->receiver ? PROT_READ | PROT_WRITE : PROT_READ, MAP_SHARED, file, 0);
    close(file);
    return sized && s->mapping != MAP_FAILED;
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
    if (!wait_cm(lane->events, lane->session, &event, deadline(setup_ms))) return false;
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
    /* Pin separate stripe ranges concurrently. Populate avoids serial faults inside ibv_reg_mr. */
    (void)madvise(lane->base, lane->bytes, MADV_HUGEPAGE);
    if (madvise(lane->base, lane->bytes, lane->session->receiver ? MADV_POPULATE_WRITE : MADV_POPULATE_READ) &&
        errno != EINVAL) { perror("madvise populate"); return false; }
    lane->data = ibv_reg_mr(id->pd, lane->base, lane->bytes, lane->session->receiver ? IBV_ACCESS_LOCAL_WRITE | IBV_ACCESS_RELAXED_ORDERING : 0);
    if (!lane->data) { perror("ibv_reg_mr data"); return false; }
    lane->control = ibv_reg_mr(id->pd, lane->proof, sizeof(lane->proof) + sizeof(lane->ack), IBV_ACCESS_LOCAL_WRITE);
    if (!lane->control) perror("ibv_reg_mr control");
    return lane->control != NULL;
}

static bool receive(struct lane *lane, void *address, uint32_t length, uint32_t key, uint64_t tag)
{
    struct ibv_sge buffer = { .addr = (uintptr_t)address, .length = length, .lkey = key };
    struct ibv_recv_wr wr = { .wr_id = tag, .sg_list = &buffer, .num_sge = 1 }, *bad;
    return !ibv_post_recv(lane->id->qp, &wr, &bad);
}

static bool post_send(struct lane *lane, void *address, uint32_t length, uint32_t key, uint64_t tag, bool signaled)
{
    struct ibv_sge buffer = { .addr = (uintptr_t)address, .length = length, .lkey = key };
    struct ibv_send_wr wr = { .wr_id = tag, .sg_list = &buffer, .num_sge = 1, .opcode = IBV_WR_SEND,
        .send_flags = signaled ? IBV_SEND_SIGNALED : 0 }, *bad;
    return !ibv_post_send(lane->id->qp, &wr, &bad);
}

static int completions(struct lane *lane, struct ibv_wc *wc, unsigned count)
{
    uint64_t until = deadline(io_ms);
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

static bool chunk_tag(EVP_CIPHER_CTX *cipher, const uint8_t key[digest_bytes], unsigned lane, size_t chunk,
    const uint8_t *bytes, size_t length, uint8_t tag[tag_bytes])
{
    uint8_t nonce[12] = { lane };
    for (unsigned i = 0; i < 8; i++) nonce[11 - i] = chunk >> (i * 8);
    int written;
    uint8_t unused[16];
    return EVP_EncryptInit_ex(cipher, EVP_aes_256_gcm(), NULL, key, nonce) &&
        EVP_EncryptUpdate(cipher, NULL, &written, bytes, length) &&
        EVP_EncryptFinal_ex(cipher, unused, &written) &&
        EVP_CIPHER_CTX_ctrl(cipher, EVP_CTRL_GCM_GET_TAG, tag_bytes, tag);
}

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

static bool digest_received(struct lane *lane, struct chunk_digests *digests, size_t received)
{
    while (digests->offset < received) {
        size_t offset = digests->offset;
        size_t length = smaller(chunk_bytes, lane->bytes - offset);
        if (length > received - offset) break;
        size_t chunk = offset / chunk_bytes;
        if (!chunk_tag(digests->cipher, lane->session->data_key, lane->index, chunk, lane->base + offset,
            length, digests->tags + 1 + chunk * tag_bytes)) return false;
        digests->offset += length;
    }
    return true;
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

static bool receive_next(struct lane *lane, size_t next, size_t messages)
{
    if (next == messages) return receive(lane, lane->proof, sizeof(lane->proof), lane->control->lkey, next);
    return receive(lane, lane->base + next * message_bytes, message_length(lane, next), lane->data->lkey, next);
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
            if (posted <= messages && !receive_next(lane, posted++, messages)) return false;
        }
        // Replenish the receive queue first so the NIC can land the next chunk during hashing.
        if (!digest_received(lane, digests, smaller(done * message_bytes, lane->bytes))) return false;
    }
    return true;
}

static bool sent(struct lane *lane, uint64_t tag)
{
    struct ibv_wc wc;
    return completions(lane, &wc, 1) == 1 && wc.status == IBV_WC_SUCCESS && wc.opcode == IBV_WC_SEND && wc.wr_id == tag;
}

static bool send_payload(struct lane *lane, size_t messages)
{
    for (size_t index = 0; index < messages; index++) {
        /* Keep a window of sends queued with one completion for each half window. */
        if (index >= depth && index % (depth / 2) == 0 && !sent(lane, index - depth / 2 - 1)) return false;
        bool signaled = (index + 1) % (depth / 2) == 0 || index + 1 == messages;
        if (!post_send(lane, lane->base + index * message_bytes, message_length(lane, index), lane->data->lkey, index, signaled)) return false;
    }
    size_t first = messages > depth ? ((messages - depth + depth / 2 - 1) / (depth / 2)) * (depth / 2) : 0;
    for (size_t index = first; index < messages; index += depth / 2) {
        if (!sent(lane, smaller(index + depth / 2, messages) - 1)) return false;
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
    lane->ack = CRYPTO_memcmp(lane->proof, proof, sizeof(lane->proof)) == 0;
    bool acknowledged = post_send(lane, &lane->ack, 1, lane->control->lkey, 0, true) && sent(lane, 0);
    if (!lane->ack) fail(s, "RDMA chunk digest mismatch");
    else if (!acknowledged) fail(s, "could not acknowledge verified stripe");
    return NULL;
}

static bool connect_lane(struct lane *lane)
{
    struct session *s = lane->session;
    struct link *link = &s->link[lane->index % s->links];
    lane->events = rdma_create_event_channel();
    if (!lane->events || rdma_create_id(lane->events, &lane->id, NULL, RDMA_PS_TCP)) return false;
    if (rdma_resolve_addr(lane->id, (struct sockaddr *)&link->local, (struct sockaddr *)&link->peer, 2000) ||
        !expect_cm(lane, RDMA_CM_EVENT_ADDR_RESOLVED) || rdma_resolve_route(lane->id, 2000) ||
        !expect_cm(lane, RDMA_CM_EVENT_ROUTE_RESOLVED) || !setup_queue(lane)) return false;
    struct chunk_digests digests = { 0 };
    bool verified = open_digests(lane, &digests) && digest_received(lane, &digests, lane->bytes) &&
        digest_proof(lane, &digests, lane->proof);
    close_digests(&digests);
    if (!verified) return false;
    struct credential auth;
    if (!authenticate(s, lane->index, &auth) || !receive(lane, &lane->ack, 1, lane->control->lkey, 0)) return false;
    struct rdma_conn_param params = { .private_data = &auth, .private_data_len = sizeof(auth), .retry_count = 7, .rnr_retry_count = 7 };
    return !rdma_connect(lane->id, &params) && expect_cm(lane, RDMA_CM_EVENT_ESTABLISHED) && uses_rocev2(lane);
}

static void *send_lane(void *opaque)
{
    struct lane *lane = opaque;
    struct session *s = lane->session;
    if (!connect_lane(lane)) {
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
    if (!send_payload(lane, messages)) {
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
    while (poll(&fd, 1, 0) > 0 && !rdma_get_cm_event(events, &event)) rdma_ack_cm_event(event);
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

static void accept_lanes(struct session *s, struct lane lanes[max_lanes], struct rdma_event_channel *events)
{
    uint64_t until = deadline(setup_ms);
    for (unsigned accepted = 0; accepted < s->lanes;) {
        struct rdma_cm_event *event;
        if (!wait_cm(events, s, &event, until)) {
            fail(s, "timed out waiting for authenticated queue pairs");
            return;
        }
        if (event->event != RDMA_CM_EVENT_CONNECT_REQUEST) {
            rdma_ack_cm_event(event);
            continue;
        }
        struct credential auth = { .lane = max_lanes }, expected;
        struct rdma_cm_id *id = event->id;
        const struct sockaddr *peer = rdma_get_peer_addr(id);
        const struct link *link = event->listen_id->context;
        /* CMA may pad private data to its fixed size. */
        if (event->param.conn.private_data_len >= sizeof(auth)) memcpy(&auth, event->param.conn.private_data, sizeof(auth));
        rdma_ack_cm_event(event);
        if (auth.lane >= s->lanes || lanes[auth.lane].id || link != &s->link[auth.lane % s->links] ||
            !peer || peer->sa_family != AF_INET || ((const struct sockaddr_in *)peer)->sin_addr.s_addr != link->peer.sin_addr.s_addr ||
            !authenticate(s, auth.lane, &expected) || CRYPTO_memcmp(&auth, &expected, sizeof(auth))) {
            rdma_reject(id, NULL, 0);
            rdma_destroy_id(id);
            continue;
        }
        struct lane *lane = &lanes[auth.lane];
        lane->id = id;
        lane->events = rdma_create_event_channel();
        if (!lane->events || rdma_migrate_id(id, lane->events) || pthread_create(&lane->thread, NULL, receive_lane, lane)) {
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

int main(int argc, char **argv)
{
    if (argc == 2 && !strcmp(argv[1], "links")) return show_links();
    pid_t parent = getppid();
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != parent || parent == 1) return 1;
    struct session s = { 0 };
    if (argc < 9 || (argc - 6) % 3 || (argc - 6) / 3 > max_links ||
        (strcmp(argv[1], "receive") && strcmp(argv[1], "send"))) return 2;
    s.receiver = !strcmp(argv[1], "receive");
    s.bytes = decimal(argv[3]);
    if (!s.bytes || s.bytes > 64ULL << 30 || !hex(argv[4], s.archive)) return 2;
    char key[2 * digest_bytes + 2];
    if (!fgets(key, sizeof(key), stdin)) return 2;
    key[strcspn(key, "\n")] = 0;
    if (!hex(key, s.secret)) return 2;
    OPENSSL_cleanse(key, sizeof(key));
    if (!HMAC(EVP_sha256(), s.secret, digest_bytes, s.archive, digest_bytes, s.data_key, NULL)) return 1;
    s.links = (argc - 6) / 3;
    size_t chunks = (s.bytes + chunk_bytes - 1) / chunk_bytes;
    s.lanes = smaller(chunks, s.links * queues_per_link);
    for (unsigned index = 0; index < s.links; index++) {
        struct link *link = &s.link[index];
        unsigned long long port = decimal(argv[8 + 3 * index]);
        if ((!s.receiver && !port) || port > UINT16_MAX ||
            !inet_pton(AF_INET, argv[6 + 3 * index], &link->local.sin_addr) ||
            !inet_pton(AF_INET, argv[7 + 3 * index], &link->peer.sin_addr)) return 2;
        link->local.sin_family = link->peer.sin_family = AF_INET;
        link->peer.sin_port = htons(port);
    }
    unsigned long long floor = decimal(argv[5]);
    if ((!floor && strcmp(argv[5], "0")) || floor > UINT32_MAX) return 2;
    if (!memory_available(s.bytes, floor) || !map_file(&s, argv[2])) {
        fail(&s, "the file could not be mapped above the host memory floor");
        return unavailable;
    }
    struct lane lanes[max_lanes] = { 0 };
    for (unsigned index = 0; index < s.lanes; index++) {
        size_t first = index * chunks / s.lanes * chunk_bytes;
        size_t end = smaller((index + 1) * chunks / s.lanes * chunk_bytes, s.bytes);
        lanes[index].session = &s;
        lanes[index].index = index;
        lanes[index].base = s.mapping + first;
        lanes[index].bytes = end - first;
    }
    struct rdma_event_channel *events = NULL;
    if (s.receiver) {
        events = rdma_create_event_channel();
        if (events && listen_links(&s, events)) accept_lanes(&s, lanes, events);
        else fail(&s, "could not listen on the selected RDMA links");
    } else {
        for (unsigned index = 0; index < s.lanes; index++) {
            struct lane *lane = &lanes[index];
            if (pthread_create(&lane->thread, NULL, send_lane, lane)) {
                fail(&s, "could not start sender queue");
                break;
            }
            lane->started = true;
        }
    }
    for (unsigned index = 0; index < s.lanes; index++) {
        if (lanes[index].started) pthread_join(lanes[index].thread, NULL);
    }
    uint64_t end = now();
    if (events) drain_events(events);
    for (unsigned index = 0; index < s.lanes; index++) destroy_lane(&lanes[index]);
    if (events) {
        for (unsigned index = 0; index < s.links; index++) {
            if (s.link[index].listener) rdma_destroy_id(s.link[index].listener);
        }
        rdma_destroy_event_channel(events);
    }
    munmap(s.mapping, s.bytes);
    OPENSSL_cleanse(s.secret, sizeof(s.secret));
    OPENSSL_cleanse(s.data_key, sizeof(s.data_key));
    if (atomic_load(&s.failed)) return atomic_load(&s.progress) ? 1 : unavailable;
    printf("OK %llu\n", (unsigned long long)(s.receiver ? 0 : end - atomic_load(&s.start)));
    return 0;
}
