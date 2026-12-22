#define _GNU_SOURCE
#include "lane.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <infiniband/verbs.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

enum { SLOTS = 64, HEADER = 16, TAG = 16, KEY = 32, HELLO = 0, SETUP_SECONDS = 2, FINISH_SECONDS = 30 };
#define RECEIVE (UINT64_C(1) << 32)

struct direction {
    EVP_CIPHER_CTX *cipher;
    uint64_t messages;
    uint8_t key[KEY];
};

struct offer {
    uint32_t ready, qpn, psn, mtu;
    uint8_t gid[16], key[KEY];
};

struct fabric_lane {
    int stream;
    size_t page, slot;
    struct ibv_context *context;
    struct ibv_pd *pd;
    struct ibv_mr *memory;
    struct ibv_comp_channel *channel;
    struct ibv_cq *cq;
    struct ibv_qp *qp;
    uint8_t *slots; /* SLOTS to send from, then SLOTS to receive into. */
    struct direction sending, receiving;
    struct { uint32_t slot; size_t length; } arrived[SLOTS];
    size_t first, waiting;
    uint32_t in_flight, next_send;
    uint8_t port, gid_index;
};

static int fail(int error)
{
    errno = error;
    return -1;
}

static int swap(int stream, const void *local, void *other, size_t size)
{
    for (size_t done = 0; done < size;) {
        ssize_t n = send(stream, (const uint8_t *)local + done, size - done, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return -1;
        done += (size_t)n;
    }
    for (size_t done = 0; done < size;) {
        ssize_t n = recv(stream, (uint8_t *)other + done, size - done, 0);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return n ? -1 : fail(ECONNRESET);
        done += (size_t)n;
    }
    return 0;
}

/* Returns 1 when both members agree to go on, 0 when either does not and -1 when the stream fails. */
static int agree(int stream, bool ready)
{
    uint8_t local = ready, other;
    if (swap(stream, &local, &other, 1))
        return -1;
    return other > 1 ? fail(EPROTO) : local && other;
}

static int cipher_open(struct direction *direction, bool encrypt)
{
    direction->cipher = EVP_CIPHER_CTX_new();
    return direction->cipher &&
           EVP_CipherInit_ex(direction->cipher, EVP_aes_256_gcm(), NULL, direction->key, NULL, encrypt) ? 0 : fail(EIO);
}

/* The queue pair delivers every message once and in order, so both ends count the nonce. */
static int cipher_begin(struct direction *direction)
{
    uint8_t nonce[12] = {0};
    uint64_t count = direction->messages++;
    memcpy(nonce, &count, sizeof(count));
    return EVP_CipherInit_ex(direction->cipher, NULL, NULL, NULL, nonce, -1) ? 0 : fail(EIO);
}

static int cipher_run(struct direction *direction, uint8_t *to, const uint8_t *from, size_t length)
{
    int written;
    return EVP_CipherUpdate(direction->cipher, to, &written, from, (int)length) && written == (int)length ? 0 : fail(EIO);
}

static uint8_t *send_slot(struct fabric_lane *lane, uint32_t slot) { return lane->slots + slot * lane->slot; }
static uint8_t *receive_slot(struct fabric_lane *lane, uint32_t slot) { return send_slot(lane, SLOTS + slot); }

static int post_receive(struct fabric_lane *lane, uint32_t slot)
{
    struct ibv_sge buffer = {(uintptr_t)receive_slot(lane, slot), (uint32_t)lane->slot, lane->memory->lkey};
    struct ibv_recv_wr wr = {.wr_id = RECEIVE | slot, .sg_list = &buffer, .num_sge = 1}, *bad;
    int error = ibv_post_recv(lane->qp, &wr, &bad);
    return error ? fail(error) : 0;
}

/* The device port that owns the stream's own address, so both paths use the same link. */
static const char *find_port(struct fabric_lane *lane)
{
    struct sockaddr_in address;
    socklen_t size = sizeof(address);
    if (getsockname(lane->stream, (struct sockaddr *)&address, &size) || address.sin_family != AF_INET)
        return "the hosts share no network";
    uint8_t wanted[16] = {[10] = 0xff, [11] = 0xff};
    memcpy(wanted + 12, &address.sin_addr, 4);
    int count = 0;
    struct ibv_device **devices = ibv_get_device_list(&count);
    for (int i = 0; devices && i < count && !lane->context; ++i) {
        struct ibv_context *context = ibv_open_device(devices[i]);
        struct ibv_device_attr device;
        if (!context)
            continue;
        if (ibv_query_device(context, &device))
            device.phys_port_cnt = 0;
        for (uint8_t port = 1; port <= device.phys_port_cnt && !lane->context; ++port) {
            struct ibv_port_attr attributes;
            if (ibv_query_port(context, port, &attributes) || attributes.state != IBV_PORT_ACTIVE)
                continue;
            for (int index = 0; index < attributes.gid_tbl_len && index < 256; ++index) {
                struct ibv_gid_entry entry;
                if (ibv_query_gid_ex(context, port, (uint32_t)index, &entry, 0) ||
                    entry.gid_type != IBV_GID_TYPE_ROCE_V2 || memcmp(entry.gid.raw, wanted, sizeof(wanted)))
                    continue;
                lane->context = context;
                lane->port = port;
                lane->gid_index = (uint8_t)index;
                break;
            }
        }
        if (!lane->context)
            ibv_close_device(context);
    }
    if (devices)
        ibv_free_device_list(devices);
    return lane->context ? NULL : "no active RoCEv2 port has this link's address";
}

static const char *prepare(struct fabric_lane *lane, struct offer *offer)
{
    const char *missing = find_port(lane);
    if (missing)
        return missing;
    struct ibv_port_attr port;
    size_t bytes = 2 * SLOTS * lane->slot;
    if (ibv_query_port(lane->context, lane->port, &port) ||
        posix_memalign((void **)&lane->slots, (size_t)sysconf(_SC_PAGESIZE), bytes))
        return "could not allocate message slots";
    memset(lane->slots, 0, bytes);
    if (!(lane->pd = ibv_alloc_pd(lane->context)) ||
        !(lane->memory = ibv_reg_mr(lane->pd, lane->slots, bytes, IBV_ACCESS_LOCAL_WRITE)))
        return "could not register message slots";
    if (!(lane->channel = ibv_create_comp_channel(lane->context)) ||
        fcntl(lane->channel->fd, F_SETFL, O_NONBLOCK) ||
        !(lane->cq = ibv_create_cq(lane->context, 2 * SLOTS, NULL, lane->channel, 0)))
        return "could not create a completion queue";
    struct ibv_qp_init_attr create = {.send_cq = lane->cq, .recv_cq = lane->cq, .qp_type = IBV_QPT_RC,
        .cap = {.max_send_wr = SLOTS, .max_recv_wr = SLOTS, .max_send_sge = 1, .max_recv_sge = 1}};
    struct ibv_qp_attr init = {.qp_state = IBV_QPS_INIT, .port_num = lane->port};
    if (!(lane->qp = ibv_create_qp(lane->pd, &create)) ||
        ibv_modify_qp(lane->qp, &init, IBV_QP_STATE | IBV_QP_PKEY_INDEX | IBV_QP_PORT | IBV_QP_ACCESS_FLAGS))
        return "could not create a queue pair";
    for (uint32_t slot = 0; slot < SLOTS; ++slot)
        if (post_receive(lane, slot))
            return "could not post receives";
    union ibv_gid gid;
    uint32_t psn;
    if (ibv_query_gid(lane->context, lane->port, lane->gid_index, &gid) ||
        getrandom(&psn, sizeof(psn), 0) != sizeof(psn) || getrandom(lane->sending.key, KEY, 0) != KEY ||
        cipher_open(&lane->sending, true))
        return "could not prepare keys";
    *offer = (struct offer){.ready = htonl(1), .qpn = htonl(lane->qp->qp_num), .psn = htonl(psn & 0xffffff),
                            .mtu = htonl(port.active_mtu)};
    memcpy(offer->gid, gid.raw, sizeof(offer->gid));
    memcpy(offer->key, lane->sending.key, KEY);
    return NULL;
}

static const char *connect_pair(struct fabric_lane *lane, const struct offer *local, const struct offer *other)
{
    uint32_t mtu = ntohl(local->mtu) < ntohl(other->mtu) ? ntohl(local->mtu) : ntohl(other->mtu);
    if (mtu < IBV_MTU_256 || mtu > IBV_MTU_4096)
        return "the other host sent an invalid MTU";
    struct ibv_qp_attr attributes = {.qp_state = IBV_QPS_RTR, .path_mtu = (enum ibv_mtu)mtu,
        .dest_qp_num = ntohl(other->qpn), .rq_psn = ntohl(other->psn), .min_rnr_timer = 1,
        .ah_attr = {.is_global = 1, .port_num = lane->port, .grh = {.sgid_index = lane->gid_index, .hop_limit = 1}}};
    memcpy(attributes.ah_attr.grh.dgid.raw, other->gid, sizeof(other->gid));
    if (ibv_modify_qp(lane->qp, &attributes, IBV_QP_STATE | IBV_QP_AV | IBV_QP_PATH_MTU | IBV_QP_DEST_QPN |
                      IBV_QP_RQ_PSN | IBV_QP_MAX_DEST_RD_ATOMIC | IBV_QP_MIN_RNR_TIMER))
        return "could not address the other host";
    /* A receiver that is out of slots delays the sender. It never drops a message. */
    attributes = (struct ibv_qp_attr){.qp_state = IBV_QPS_RTS, .sq_psn = ntohl(local->psn), .timeout = 14,
        .retry_cnt = 7, .rnr_retry = 7};
    if (ibv_modify_qp(lane->qp, &attributes, IBV_QP_STATE | IBV_QP_SQ_PSN | IBV_QP_TIMEOUT | IBV_QP_RETRY_CNT |
                      IBV_QP_RNR_RETRY | IBV_QP_MAX_QP_RD_ATOMIC))
        return "could not start the queue pair";
    memcpy(lane->receiving.key, other->key, KEY);
    return cipher_open(&lane->receiving, false) ? "could not prepare keys" : NULL;
}

static int reap(struct fabric_lane *lane)
{
    struct ibv_wc done[16];
    int count = ibv_poll_cq(lane->cq, 16, done);
    if (count < 0)
        return fail(EIO);
    for (int i = 0; i < count; ++i) {
        if (done[i].status != IBV_WC_SUCCESS) {
            fprintf(stderr, "RoCEv2 lane: %s\n", ibv_wc_status_str(done[i].status));
            return fail(ECONNRESET);
        }
        if (!(done[i].wr_id & RECEIVE)) {
            --lane->in_flight;
            continue;
        }
        size_t length = done[i].byte_len;
        if (length != HEADER + TAG && length != HEADER + lane->page + TAG)
            return fail(EPROTO);
        size_t at = (lane->first + lane->waiting++) % SLOTS;
        lane->arrived[at].slot = (uint32_t)done[i].wr_id;
        lane->arrived[at].length = length;
    }
    return count;
}

static uint64_t milliseconds(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
}

/* A port can look usable while the path is not, so nothing depends on it before one message each way. */
static const char *try_path(struct fabric_lane *lane)
{
    struct fabric_message message;
    int got = 0;
    if (fabric_lane_send(lane, HELLO, 0, NULL, 0) != 1)
        return "could not send a first message";
    for (uint64_t deadline = milliseconds() + SETUP_SECONDS * 1000; !got || lane->in_flight;) {
        if (milliseconds() > deadline)
            return "the first message did not arrive";
        if (got ? reap(lane) < 0 : (got = fabric_lane_next(lane, &message)) < 0)
            return "the first message failed";
    }
    return message.op != HELLO || message.page || message.length || fabric_lane_take(lane, NULL)
        ? "the first message was not authentic" : NULL;
}

int fabric_lane_open(struct fabric_lane **out, int stream, size_t page_size)
{
    *out = NULL;
    struct fabric_lane *lane = calloc(1, sizeof(*lane));
    if (!lane)
        return -1;
    lane->stream = stream;
    lane->page = page_size;
    lane->slot = (HEADER + page_size + TAG + 63) & ~(size_t)63;
    struct offer local = {0}, other = {0};
    const char *problem = prepare(lane, &local);
    if (problem)
        local = (struct offer){0};
    int agreed = swap(stream, &local, &other, sizeof(local)) ? -1 : local.ready && other.ready;
    if (agreed > 0) {
        problem = connect_pair(lane, &local, &other);
        agreed = agree(stream, !problem);
    }
    if (agreed > 0) {
        problem = try_path(lane);
        agreed = agree(stream, !problem);
    }
    OPENSSL_cleanse(&local, sizeof(local));
    OPENSSL_cleanse(&other, sizeof(other));
    if (agreed > 0) {
        fprintf(stderr, "coherent RAM uses RoCEv2 on %s\n", ibv_get_device_name(lane->context->device));
        *out = lane;
        return 0;
    }
    int saved = errno;
    if (!agreed)
        fprintf(stderr, "coherent RAM uses the stream: %s\n", problem ? problem : "the other host cannot use RoCEv2");
    fabric_lane_close(lane);
    errno = saved;
    return agreed;
}

int fabric_lane_fd(const struct fabric_lane *lane) { return lane->channel->fd; }

int fabric_lane_arm(struct fabric_lane *lane)
{
    struct ibv_cq *cq;
    void *context;
    unsigned events = 0;
    while (!ibv_get_cq_event(lane->channel, &cq, &context))
        ++events;
    if (errno != EAGAIN)
        return -1;
    if (events)
        ibv_ack_cq_events(lane->cq, events);
    int error = ibv_req_notify_cq(lane->cq, 0);
    return error ? fail(error) : 0;
}

int fabric_lane_send(struct fabric_lane *lane, uint32_t op, uint32_t page, const void *body, size_t length)
{
    if (length && length != lane->page)
        return fail(EINVAL);
    if (lane->in_flight == SLOTS && reap(lane) < 0)
        return -1;
    if (lane->in_flight == SLOTS)
        return 0;
    /* Sends complete in order, so the oldest slot is the free one. */
    uint32_t slot = lane->next_send++ % SLOTS;
    uint8_t *to = send_slot(lane, slot);
    uint32_t header[HEADER / 4] = {htonl(op), htonl(page)};
    int written;
    if (cipher_begin(&lane->sending) || cipher_run(&lane->sending, to, (const uint8_t *)header, HEADER) ||
        (length && cipher_run(&lane->sending, to + HEADER, body, length)) ||
        !EVP_CipherFinal_ex(lane->sending.cipher, to + HEADER + length, &written) ||
        !EVP_CIPHER_CTX_ctrl(lane->sending.cipher, EVP_CTRL_GCM_GET_TAG, TAG, to + HEADER + length))
        return fail(EIO);
    struct ibv_sge buffer = {(uintptr_t)to, (uint32_t)(HEADER + length + TAG), lane->memory->lkey};
    struct ibv_send_wr wr = {.wr_id = slot, .sg_list = &buffer, .num_sge = 1, .opcode = IBV_WR_SEND,
                             .send_flags = IBV_SEND_SIGNALED}, *bad;
    int error = ibv_post_send(lane->qp, &wr, &bad);
    if (error)
        return fail(error);
    ++lane->in_flight;
    return 1;
}

int fabric_lane_next(struct fabric_lane *lane, struct fabric_message *message)
{
    if (!lane->waiting && reap(lane) < 0)
        return -1;
    if (!lane->waiting)
        return 0;
    uint32_t header[HEADER / 4];
    if (cipher_begin(&lane->receiving) ||
        cipher_run(&lane->receiving, (uint8_t *)header, receive_slot(lane, lane->arrived[lane->first].slot), HEADER))
        return -1;
    *message = (struct fabric_message){ntohl(header[0]), ntohl(header[1]),
                                       lane->arrived[lane->first].length - HEADER - TAG};
    return 1;
}

int fabric_lane_take(struct fabric_lane *lane, void *body)
{
    uint32_t slot = lane->arrived[lane->first].slot;
    size_t length = lane->arrived[lane->first].length - HEADER - TAG;
    uint8_t *from = receive_slot(lane, slot) + HEADER, unused[TAG];
    int written;
    if ((length && cipher_run(&lane->receiving, body, from, length)) ||
        !EVP_CIPHER_CTX_ctrl(lane->receiving.cipher, EVP_CTRL_GCM_SET_TAG, TAG, from + length) ||
        !EVP_CipherFinal_ex(lane->receiving.cipher, unused, &written))
        return fail(EBADMSG);
    lane->first = (lane->first + 1) % SLOTS;
    --lane->waiting;
    return post_receive(lane, slot);
}

int fabric_lane_finish(struct fabric_lane *lane)
{
    for (uint64_t deadline = milliseconds() + FINISH_SECONDS * 1000; lane->in_flight;) {
        if (reap(lane) < 0)
            return -1;
        if (milliseconds() > deadline)
            return fail(ETIMEDOUT);
    }
    int agreed = agree(lane->stream, true);
    return agreed > 0 ? 0 : agreed ? -1 : fail(EPROTO);
}

void fabric_lane_close(struct fabric_lane *lane)
{
    if (!lane)
        return;
    if (lane->qp) ibv_destroy_qp(lane->qp);
    if (lane->cq) ibv_destroy_cq(lane->cq);
    if (lane->channel) ibv_destroy_comp_channel(lane->channel);
    if (lane->memory) ibv_dereg_mr(lane->memory);
    if (lane->pd) ibv_dealloc_pd(lane->pd);
    if (lane->context) ibv_close_device(lane->context);
    free(lane->slots);
    EVP_CIPHER_CTX_free(lane->sending.cipher);
    EVP_CIPHER_CTX_free(lane->receiving.cipher);
    OPENSSL_cleanse(lane, sizeof(*lane));
    free(lane);
}
