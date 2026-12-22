#define _GNU_SOURCE
#include "coherence.h"
#include "lane.h"

#include <arpa/inet.h>
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/kvm.h>
#include <linux/userfaultfd.h>
#include <poll.h>
#include <pthread.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef UFFDIO_CONTINUE_MODE_WP
#define UFFDIO_CONTINUE_MODE_WP (1ULL << 1)
#endif

enum operation { GET_WRITE = 1, DATA = 2, QUIET = 3, GET_READ, READ_DATA, UPGRADE, GRANT, DONE };
enum location { NO_COPY, WANT_READ, WANT_WRITE, OWNED, SHARED, UPGRADING };
struct header { uint32_t op, page; };
struct frame {
    struct header header;
    size_t offset;
    struct frame *next;
};

struct fabric_coherence {
    uint8_t *guest, *alias, *location, *backed, *zero;
    size_t page, pages, bytes, primary_bytes, max_backed, backed_pages;
    uint64_t gpa;
    uint32_t slot;
    int vm, stream, uffd, stop;
    struct fabric_lane *lane; /* Carries every frame once open. The stream then only shows that the peer is alive. */
    pthread_t thread;
    struct header incoming;
    size_t received;
    struct frame *head, *tail;
    bool local_quiet, peer_quiet, local_done, peer_done, registered, primary, read_sharing;
    struct fabric_coherence_stats stats;
};

static int fail(int error)
{
    errno = error;
    return -1;
}

static void fatal(const char *what)
{
    perror(what);
    _exit(125);
}

static uint8_t *payload(struct fabric_coherence *c, uint32_t page)
{
    return c->alias + (size_t)page * c->page;
}

static int reserve_backing(struct fabric_coherence *c, uint32_t page)
{
    if (c->backed[page])
        return 0;
    if (c->backed_pages == c->max_backed)
        return fail(ENOSPC);
    c->backed[page] = 1;
    ++c->backed_pages;
    if (c->backed_pages > c->stats.peak_backed_pages)
        c->stats.peak_backed_pages = c->backed_pages;
    return 0;
}

static int discard_backing(struct fabric_coherence *c, uint32_t page)
{
    if (!c->backed[page])
        return 0;
    if (madvise(payload(c, page), c->page, MADV_REMOVE))
        return -1;
    c->backed[page] = 0;
    --c->backed_pages;
    ++c->stats.discarded_pages;
    return 0;
}

static void enqueue(struct fabric_coherence *c, enum operation op, uint32_t page)
{
    struct frame *f = calloc(1, sizeof(*f));
    if (!f)
        fatal("KVM fabric frame allocation");
    f->header = (struct header){htonl(op), htonl(page)};
    if (c->tail)
        c->tail->next = f;
    else
        c->head = f;
    c->tail = f;
}

static bool carries_page(uint32_t op) { return op == DATA || op == READ_DATA; }

static bool transient(void)
{
    return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR;
}

/* The alias stays immutable after release until the peer has received the
 * complete DATA frame and later transfers ownership back to this host. */
static int send_frame(struct fabric_coherence *c)
{
    struct frame *f = c->head;
    uint32_t op = ntohl(f->header.op), page = ntohl(f->header.page);
    bool data = carries_page(op);
    size_t size = sizeof(f->header), bytes = data ? c->page : 0;
    const uint8_t *source = !data ? NULL : c->backed[page] ? payload(c, page) : c->zero;
    if (c->lane) {
        int sent = fabric_lane_send(c->lane, op, page, source, bytes);
        if (sent <= 0)
            return sent; /* The frame stays at the head until a slot is free. */
        f->offset = size + bytes;
    } else {
        struct iovec iov[2];
        size_t count = 0;
        if (f->offset < size)
            iov[count++] = (struct iovec){(uint8_t *)&f->header + f->offset, size - f->offset};
        if (data) {
            size_t offset = f->offset > size ? f->offset - size : 0;
            iov[count++] = (struct iovec){(void *)(source + offset), bytes - offset};
        }
        struct msghdr msg = {.msg_iov = iov, .msg_iovlen = count};
        ssize_t n = sendmsg(c->stream, &msg, MSG_DONTWAIT | MSG_NOSIGNAL);
        if (n < 0)
            return transient() ? 0 : -1;
        f->offset += (size_t)n;
        if (!n)
            return fail(EPIPE);
    }
    if (f->offset == size + bytes) {
        c->stats.pages_sent += data;
        /* The receiver can only send this page back after it gets the frame.
         * This thread drops the inaccessible old copy before processing that reply. */
        if ((op == DATA || op == GRANT) && discard_backing(c, page))
            return -1;
        c->head = f->next;
        if (!c->head)
            c->tail = NULL;
        free(f);
    }
    return 0;
}

static int resume_page(struct fabric_coherence *c, uint32_t page, bool readonly)
{
    if (reserve_backing(c, page))
        return -1;
    /* A sparse tmpfs hole must first have a page-cache page for CONTINUE.
     * A read through this separate mapping materializes it without writing. */
    (void)*(volatile uint8_t *)payload(c, page);
    struct uffdio_continue operation = {
        .range = {(uintptr_t)(c->guest + (size_t)page * c->page), c->page},
        .mode = readonly ? UFFDIO_CONTINUE_MODE_WP : 0,
    };
    if (ioctl(c->uffd, UFFDIO_CONTINUE, &operation) < 0)
        return errno == EEXIST ? 0 : -1;
    return operation.mapped == (int64_t)c->page ? 0 : fail(EIO);
}

static int handle_fault(struct fabric_coherence *c)
{
    struct uffd_msg msg;
    ssize_t n = read(c->uffd, &msg, sizeof(msg));
    if (n < 0 && transient())
        return 0;
    if (n != sizeof(msg) || msg.event != UFFD_EVENT_PAGEFAULT)
        return fail(EPROTO);
    uint64_t offset = msg.arg.pagefault.address - (uintptr_t)c->guest;
    if (offset >= c->bytes)
        return fail(EPROTO);
    uint32_t page = offset / c->page;
    ++c->stats.faults;
    bool write = (msg.arg.pagefault.flags & UFFD_PAGEFAULT_FLAG_WRITE) != 0;
    switch (c->location[page]) {
    case OWNED:
        return resume_page(c, page, false);
    case SHARED:
        if (!write)
            return resume_page(c, page, true);
        c->location[page] = UPGRADING;
        ++c->stats.upgrades;
        enqueue(c, UPGRADE, page);
        break;
    case NO_COPY: {
        bool reader = !write && c->read_sharing;
        c->location[page] = reader ? WANT_READ : WANT_WRITE;
        ++c->stats.requests;
        enqueue(c, reader ? GET_READ : GET_WRITE, page);
        break;
    }
    }
    return 0;
}

/* A page may only arrive where this host asked for it. */
static bool expects(const struct fabric_coherence *c, uint32_t op, uint32_t page)
{
    return page < c->pages && c->location[page] == (op == READ_DATA ? WANT_READ : WANT_WRITE);
}

/* Act on a whole frame. A page frame was expected and its bytes are in place. */
static int handle_frame(struct fabric_coherence *c, uint32_t op, uint32_t page)
{
    if (op == QUIET) {
        if (page != 0 || c->peer_quiet)
            return fail(EPROTO);
        c->peer_quiet = true;
    } else if (op == DONE) {
        if (page != 0 || !c->local_quiet || !c->peer_quiet || c->peer_done)
            return fail(EPROTO);
        c->peer_done = true;
    } else if (page >= c->pages) {
        return fail(EPROTO);
    } else if (op == GET_READ || op == GET_WRITE || op == UPGRADE) {
        if (c->peer_quiet || (!c->read_sharing && op != GET_WRITE))
            return fail(EPROTO);
        bool competing = c->location[page] == UPGRADING;
        if (op == UPGRADE) {
            if (!competing && c->location[page] != SHARED)
                return fail(EPROTO);
            /* Both readers requested the writer lease. The peer drops its
             * replica, grants primary, then requests primary's current bytes. */
            if (competing && c->primary)
                return 0;
        } else if (c->location[page] != OWNED) {
            return fail(EPROTO);
        }
        /* Drop old writable KVM stage-2 translations even when downgrading
         * to a reader. Subsequent accesses must take the new permissions. */
        if (madvise(c->guest + (size_t)page * c->page, c->page, MADV_DONTNEED))
            return -1;
        if (op == GET_READ) {
            c->location[page] = SHARED;
            ++c->stats.read_grants;
            enqueue(c, READ_DATA, page);
        } else if (op == GET_WRITE) {
            c->location[page] = NO_COPY;
            enqueue(c, DATA, page);
        } else {
            bool retry = competing && !c->local_quiet;
            c->location[page] = retry ? WANT_WRITE : NO_COPY;
            enqueue(c, GRANT, page);
            if (retry) {
                ++c->stats.requests;
                enqueue(c, GET_WRITE, page);
            }
        }
    } else if (carries_page(op)) {
        bool reader = op == READ_DATA;
        c->location[page] = reader ? SHARED : OWNED;
        ++c->stats.pages_received;
        if (!c->local_quiet && resume_page(c, page, reader))
            return -1;
    } else if (op == GRANT) {
        if (c->location[page] != UPGRADING)
            return fail(EPROTO);
        struct uffdio_writeprotect wp = {
            .range = {(uintptr_t)(c->guest + (size_t)page * c->page), c->page},
        };
        c->location[page] = OWNED;
        if (!c->local_quiet && (ioctl(c->uffd, UFFDIO_WRITEPROTECT, &wp) || resume_page(c, page, false)))
            return -1;
    } else {
        return fail(EPROTO);
    }
    return 0;
}

static int receive_frame(struct fabric_coherence *c)
{
    const size_t hsize = sizeof(c->incoming);
    uint32_t page = ntohl(c->incoming.page);
    uint8_t *p;
    size_t len;
    if (c->received < hsize) {
        p = (uint8_t *)&c->incoming + c->received;
        len = hsize - c->received;
    } else {
        if (reserve_backing(c, page))
            return -1;
        p = payload(c, page) + (c->received - hsize);
        len = hsize + c->page - c->received;
    }
    ssize_t n = recv(c->stream, p, len, MSG_DONTWAIT);
    if (n < 0)
        return transient() ? 0 : -1;
    if (!n)
        return fail(ECONNRESET);
    c->received += (size_t)n;
    if (c->received < hsize)
        return 0;
    uint32_t op = ntohl(c->incoming.op);
    page = ntohl(c->incoming.page);
    if (carries_page(op)) {
        if (!expects(c, op, page))
            return fail(EPROTO);
        if (c->received < hsize + c->page)
            return 0;
    }
    if (handle_frame(c, op, page))
        return -1;
    c->received = 0;
    return 0;
}

/* Returns whether the lane had a message. Its header is only trusted once the whole message is authentic. */
static int receive_message(struct fabric_coherence *c)
{
    struct fabric_message message;
    int got = fabric_lane_next(c->lane, &message);
    if (got <= 0)
        return got;
    bool data = carries_page(message.op);
    if (message.length != (data ? c->page : 0) || (data && !expects(c, message.op, message.page)))
        return fail(EPROTO);
    if (data && reserve_backing(c, message.page))
        return -1;
    if (fabric_lane_take(c->lane, data ? payload(c, message.page) : NULL) ||
        handle_frame(c, message.op, message.page))
        return -1;
    return 1;
}

static bool exchange(struct fabric_coherence *c)
{
    bool progress = false;
    int n;
    while ((n = receive_message(c)) > 0)
        progress = true;
    if (n < 0)
        fatal("KVM fabric ownership receive");
    for (struct frame *sending; (sending = c->head); progress = true) {
        if (send_frame(c))
            fatal("KVM fabric ownership send");
        if (c->head == sending)
            break;
    }
    return progress;
}

static void *pager_loop(void *arg)
{
    struct fabric_coherence *c = arg;
    while (!c->local_done || !c->peer_done || c->head) {
        /* QUIET seals requests. DONE follows any responses to requests that
         * were still in transit and permits ordinary EOF on both sides. */
        if (c->local_quiet && c->peer_quiet && !c->local_done) {
            enqueue(c, DONE, 0);
            c->local_done = true;
        }
        bool busy = false;
        if (c->lane && !(busy = exchange(c))) {
            /* Look again after arming, because an earlier completion raises no event. */
            if (fabric_lane_arm(c->lane))
                fatal("KVM fabric completion event");
            busy = exchange(c);
        }
        struct pollfd wait[] = {
            {c->lane ? -1 : c->stream, (short)((c->peer_done ? 0 : POLLIN) | (c->head ? POLLOUT : 0)), 0},
            {c->local_quiet ? -1 : c->uffd, POLLIN, 0},
            {c->local_quiet ? -1 : c->stop, POLLIN, 0},
            {c->lane ? fabric_lane_fd(c->lane) : -1, POLLIN, 0},
            {c->lane ? c->stream : -1, POLLRDHUP, 0},
        };
        if (poll(wait, 5, busy ? 0 : -1) < 0) {
            if (errno == EINTR)
                continue;
            fatal("KVM fabric poll");
        }
        /* An idle queue pair does not notice that the peer has gone. */
        if (wait[4].revents)
            fatal("KVM fabric peer closed");
        if (!c->peer_done && (wait[0].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL))) {
            if (receive_frame(c))
                fatal("KVM fabric ownership receive");
        }
        if (wait[1].revents && handle_fault(c))
            fatal("KVM fabric page fault");
        if (wait[2].revents) {
            c->local_quiet = true;
            enqueue(c, QUIET, 0);
        }
        if ((wait[0].revents & POLLOUT) && c->head && send_frame(c))
            fatal("KVM fabric ownership send");
        if (c->head && (wait[0].revents & (POLLHUP | POLLERR | POLLNVAL)))
            fatal("KVM fabric ownership stream closed while sending");
    }
    if (c->lane && fabric_lane_finish(c->lane))
        fatal("KVM fabric finish");
    return NULL;
}

static int hello(struct fabric_coherence *c, bool primary)
{
    uint64_t local[] = {htobe64(UINT64_C(0x4b564d44534d0007)), htobe64(c->gpa),
        htobe64(c->bytes), htobe64(c->page), htobe64(primary), htobe64(c->read_sharing),
        htobe64(c->primary_bytes)};
    uint64_t other[sizeof(local) / sizeof(local[0])];
    for (size_t off = 0; off < sizeof(local);) {
        ssize_t n = send(c->stream, (uint8_t *)local + off, sizeof(local)-off, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return -1;
        off += (size_t)n;
    }
    for (size_t off = 0; off < sizeof(other);) {
        ssize_t n = recv(c->stream, (uint8_t *)other + off, sizeof(other)-off, 0);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return n ? -1 : fail(ECONNRESET);
        off += (size_t)n;
    }
    uint64_t options = be64toh(other[5]);
    if (options > 1)
        return fail(EPROTO);
    c->read_sharing = c->read_sharing && options;
    local[5] = other[5];
    local[4] = htobe64(!primary);
    return memcmp(local, other, sizeof(local)) ? fail(EPROTO) : 0;
}

static int open_userfaultfd(void)
{
    /* An external supervisor can pass an authorized device before dropping privileges. */
    const char *inherited = getenv("FABRIC_COHERENT_UFFD_DEVICE");
    if (inherited && !strcmp(inherited, "5"))
        return ioctl(5, USERFAULTFD_IOC_NEW, O_NONBLOCK | O_CLOEXEC);
    int device = open("/dev/userfaultfd", O_RDWR | O_CLOEXEC);
    if (device >= 0) {
        int fd = ioctl(device, USERFAULTFD_IOC_NEW, O_NONBLOCK | O_CLOEXEC);
        int error = errno;
        close(device);
        if (fd >= 0)
            return fd;
        errno = error;
    }
    /* KVM needs kernel-originated faults. UFFD_USER_MODE_ONLY is insufficient. */
    return syscall(SYS_userfaultfd, O_NONBLOCK | O_CLOEXEC);
}

static int cleanup(struct fabric_coherence *c)
{
    if (c->registered) {
        struct kvm_userspace_memory_region slot = {.slot = c->slot, .guest_phys_addr = c->gpa};
        if (ioctl(c->vm, KVM_SET_USER_MEMORY_REGION, &slot) < 0)
            return -1;
    }
    fabric_lane_close(c->lane);
    if (c->uffd >= 0) close(c->uffd);
    if (c->guest != MAP_FAILED) munmap(c->guest, c->bytes);
    if (c->alias != MAP_FAILED) munmap(c->alias, c->bytes);
    if (c->stop >= 0) close(c->stop);
    if (c->stream >= 0) close(c->stream);
    free(c->location);
    free(c->backed);
    free(c->zero);
    free(c);
    return 0;
}

int fabric_coherence_open(struct fabric_coherence **out, int vm, uint32_t slot,
                          uint64_t gpa, size_t bytes, size_t primary_bytes, int socket, bool primary)
{
    long page = sysconf(_SC_PAGESIZE);
    if (!out || vm < 0 || socket < 0 || page <= 0 || !bytes || bytes % page ||
        gpa % page || primary_bytes > bytes || primary_bytes % page || bytes > UINT64_MAX - gpa || bytes / page > UINT32_MAX)
        return fail(EINVAL);
    *out = NULL;
    struct fabric_coherence *c = calloc(1, sizeof(*c));
    if (!c)
        return -1;
    c->guest = c->alias = MAP_FAILED;
    c->vm = vm;
    c->slot = slot;
    c->primary = primary;
    c->gpa = gpa;
    c->bytes = bytes;
    c->primary_bytes = primary_bytes;
    c->page = c->stats.page_size = (size_t)page;
    c->pages = bytes / page;
    c->max_backed = (primary ? primary_bytes : bytes - primary_bytes) / c->page;
    c->stream = fcntl(socket, F_DUPFD_CLOEXEC, 0);
    c->uffd = c->stop = -1;
    if (c->stream < 0)
        goto error;
    c->location = calloc(c->pages, sizeof(*c->location));
    c->backed = calloc(c->pages, sizeof(*c->backed));
    c->zero = calloc(c->page, 1);
    if (!c->location || !c->backed || !c->zero)
        goto error;
    size_t split = primary_bytes / c->page;
    if (primary)
        memset(c->location, OWNED, split);
    else
        memset(c->location + split, OWNED, c->pages - split);
    int backing = memfd_create("kvm-fabric-ram", MFD_CLOEXEC);
    if (backing < 0)
        goto error;
    if (ftruncate(backing, bytes) == 0) {
        c->guest = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_SHARED, backing, 0);
        if (c->guest != MAP_FAILED)
            c->alias = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_SHARED, backing, 0);
    }
    int saved = errno;
    close(backing);
    errno = saved;
    if (c->alias == MAP_FAILED || madvise(c->guest, bytes, MADV_NOHUGEPAGE) ||
        madvise(c->alias, bytes, MADV_NOHUGEPAGE))
        goto error;
    c->uffd = open_userfaultfd();
    if (c->uffd < 0)
        goto error;
    struct uffdio_api uapi = {.api = UFFD_API,
        .features = UFFD_FEATURE_MISSING_SHMEM | UFFD_FEATURE_MINOR_SHMEM};
    struct uffdio_register reg = {.range = {(uintptr_t)c->guest, bytes},
        .mode = UFFDIO_REGISTER_MODE_MISSING | UFFDIO_REGISTER_MODE_MINOR};
    if (ioctl(c->uffd, UFFDIO_API, &uapi))
        goto error;
    c->read_sharing = uapi.features & UFFD_FEATURE_WP_HUGETLBFS_SHMEM;
    if (c->read_sharing)
        reg.mode |= UFFDIO_REGISTER_MODE_WP;
    if (ioctl(c->uffd, UFFDIO_REGISTER, &reg))
        goto error;
    /* An older UAPI can advertise shmem WP before it supports CONTINUE(WP).
     * Probe the actual mapping before granting a single read replica. */
    if (c->read_sharing) {
        c->read_sharing = (reg.ioctls & (UINT64_C(1) << _UFFDIO_WRITEPROTECT))
                       && resume_page(c, 0, true) == 0;
        if (madvise(c->guest, c->page, MADV_DONTNEED) || discard_backing(c, 0))
            goto error;
    }
    if (!(reg.ioctls & (UINT64_C(1) << _UFFDIO_CONTINUE))) {
        errno = EOPNOTSUPP;
        goto error;
    }
    c->stop = eventfd(0, EFD_CLOEXEC);
    if (c->stop < 0)
        goto error;
    struct kvm_userspace_memory_region region = {
        .slot = slot, .guest_phys_addr = gpa, .memory_size = bytes,
        .userspace_addr = (uintptr_t)c->guest,
    };
    if (ioctl(vm, KVM_SET_USER_MEMORY_REGION, &region))
        goto error;
    c->registered = true;
    if (hello(c, primary) || fabric_lane_open(&c->lane, c->stream, c->page))
        goto error;
    fprintf(stderr, "KVM fabric RAM: %zu-byte pages, %s\n",
            c->page, c->read_sharing ? "shared readers" : "exclusive ownership");
    int e = pthread_create(&c->thread, NULL, pager_loop, c);
    if (e) {
        errno = e;
        goto error;
    }
    *out = c;
    return 0;
error:
    saved = errno;
    if (c->stream >= 0)
        shutdown(c->stream, SHUT_RDWR);
    cleanup(c);
    return fail(saved);
}

bool fabric_coherence_rocev2(const struct fabric_coherence *c)
{
    return c->lane != NULL;
}

void *fabric_coherence_ram(struct fabric_coherence *c)
{
    return c->guest;
}

int fabric_coherence_close(struct fabric_coherence *c, struct fabric_coherence_stats *stats)
{
    if (!c)
        return fail(EINVAL);
    if (eventfd_write(c->stop, 1))
        return -1;
    int e = pthread_join(c->thread, NULL);
    if (e)
        return fail(e);
    if (stats)
        *stats = c->stats;
    return cleanup(c);
}
