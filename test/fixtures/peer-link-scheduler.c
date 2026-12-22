// Drives the engine's request scheduler with stand-in queue pairs: every reply it posts is recorded instead of sent,
// and disk workers are occupied or freed by setting their state, so each case is decided by events alone.
#include "../../native/peer-link/engine.c"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <search.h>
#include <stdlib.h>
#include <sys/uio.h>

extern ssize_t __real_preadv2(int fd, const struct iovec *iov, int iovcnt, off_t offset, int flags);

static int nowait_failure;
static unsigned claim_comparisons;
static int (*compare_claim)(const void *, const void *);

extern void *__real_tfind(const void *, void *const *, int (*)(const void *, const void *));

static int count_claim_comparison(const void *a, const void *b)
{
    claim_comparisons++;
    return compare_claim(a, b);
}

void *__wrap_tfind(const void *key, void *const *root, int (*compare)(const void *, const void *))
{
    compare_claim = compare;
    return __real_tfind(key, root, count_claim_comparison);
}

ssize_t __wrap_preadv2(int fd, const struct iovec *iov, int iovcnt, off_t offset, int flags)
{
    if (nowait_failure) {
        errno = nowait_failure;
        return -1;
    }
    return __real_preadv2(fd, iov, iovcnt, offset, flags);
}

static struct ibv_context context;
static struct ibv_qp queues[lane_count];
static struct { unsigned lane; uint64_t id; } replies[64];
static unsigned reply_count;
static uint64_t sequence[lane_count], clock_tick;

static int record_send(struct ibv_qp *qp, struct ibv_send_wr *wr, struct ibv_send_wr **bad)
{
    (void)bad;
    const struct frame *frame = (const void *)(uintptr_t)wr->sg_list->addr;
    assert(reply_count < sizeof(replies) / sizeof(replies[0]));
    replies[reply_count].lane = qp - queues;
    replies[reply_count++].id = frame->id;
    return 0;
}

static int accept_receive(struct ibv_qp *qp, struct ibv_recv_wr *wr, struct ibv_recv_wr **bad)
{
    (void)qp;
    (void)wr;
    (void)bad;
    return 0;
}

static void ignore(struct engine *e) { (void)e; }

static struct engine *make_engine(void)
{
    struct engine *e = calloc(1, sizeof(*e));
    assert(e);
    context.ops.post_send = record_send;
    context.ops.post_recv = accept_receive;
    e->server = true;
    e->notify = ignore;
    e->signal = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
    assert(e->signal >= 0);
    memset(e->key, 0x65, sizeof(e->key));
    pthread_mutex_init(&e->lock, NULL);
    pthread_cond_init(&e->disk_ready, NULL);
    for (unsigned index = 0; index < lane_count; index++) {
        struct lane *lane = &e->lanes[index];
        lane->capacity = index == lane_bulk ? bulk_bytes : small_bytes;
        lane->stride = (sizeof(struct frame) + lane->capacity + 4095) & ~(size_t)4095;
        lane->memory = calloc(2 * wire_slots, lane->stride);
        lane->id = calloc(1, sizeof(*lane->id));
        lane->mr = calloc(1, sizeof(*lane->mr));
        lane->cipher = EVP_CIPHER_CTX_new();
        assert(lane->memory && lane->id && lane->mr && lane->cipher);
        queues[index].context = &context;
        lane->id->qp = &queues[index];
        for (unsigned slot = 0; slot < wire_slots; slot++) {
            lane->receive[slot].message = (void *)((uint8_t *)lane->memory + slot * lane->stride);
            lane->send[slot].message = (void *)((uint8_t *)lane->memory + (slot + wire_slots) * lane->stride);
        }
    }
    e->ready = true;
    return e;
}

static uint32_t add_handle(struct engine *e, const char *path, uint32_t scope, bool writable, bool gate)
{
    int fd = open(path, writable ? O_RDWR : O_RDONLY);
    assert(fd >= 0);
    assert(link_reserve_file());
    uint32_t id = 1;
    assert(!link_register(e, scope, &id, fd, writable, false, now() + 60ull * 1000000000, gate));
    return id;
}

// Queues a call the way receive_frame leaves it, and returns its id.
static uint64_t queue(struct engine *e, unsigned index, uint8_t op, uint32_t scope, uint32_t handle, uint32_t requested)
{
    struct lane *lane = &e->lanes[index];
    unsigned slot = 0;
    while (lane->incoming[slot].arrived || lane->receive[slot].used) slot++;
    assert(slot < wire_slots);
    struct frame *frame = lane->receive[slot].message;
    const uint64_t seq = ++sequence[index];
    *frame = (struct frame){ .seq = seq, .id = seq, .scope = scope, .handle = handle, .op = op, .direction = call,
        .requested = requested, .length = op == op_write ? requested : 0 };
    lane->receive[slot].used = true;
    lane->incoming[slot].arrived = ++clock_tick;
    lane->incoming[slot].needs_worker = false;
    return seq;
}

static void hold_workers(struct engine *e, unsigned count)
{
    for (unsigned i = 0; i < disk_workers; i++) {
        e->disk[i].work = (struct read_work){ .waiting = i < count };
    }
}

// Completes whatever a disk worker holds, as disk_work does once its system call returns.
static void finish_workers(struct engine *e)
{
    for (unsigned i = 0; i < disk_workers; i++) {
        struct read_work *work = &e->disk[i].work;
        if (work->waiting && work->handle) {
            work->waiting = false;
            work->done = true;
        }
    }
}

static void release_sends(struct engine *e)
{
    for (unsigned index = 0; index < lane_count; index++)
        for (unsigned slot = lane_slots; slot < wire_slots; slot++) e->lanes[index].send[slot].used = false;
}

static void expect(unsigned count, const unsigned *lanes, const uint64_t *ids)
{
    if (reply_count != count) {
        fprintf(stderr, "expected %u replies, saw %u\n", count, reply_count);
        abort();
    }
    for (unsigned i = 0; i < count; i++) {
        if (replies[i].lane != lanes[i] || replies[i].id != ids[i]) {
            fprintf(stderr, "reply %u: expected lane %u id %llu, saw lane %u id %llu\n", i, lanes[i],
                (unsigned long long)ids[i], replies[i].lane, (unsigned long long)replies[i].id);
            abort();
        }
    }
    reply_count = 0;
}

static bool queued(const struct engine *e)
{
    for (unsigned index = 0; index < lane_count; index++)
        for (unsigned slot = 0; slot < wire_slots; slot++) if (e->lanes[index].incoming[slot].arrived) return true;
    return false;
}

// With both disk workers occupied, a cached read on another descriptor is answered. A write that needs a worker
// waits for one, and a read or close queued behind it on the same descriptor waits behind it.
static void busy_workers(const char *cached, const char *output)
{
    struct engine *e = make_engine();
    const uint32_t reader = add_handle(e, cached, 7, false, false);
    const uint32_t writer = add_handle(e, output, 8, true, false);
    hold_workers(e, disk_workers);
    const uint64_t write = queue(e, lane_bulk, op_write, 8, writer, 4096);
    const uint64_t read = queue(e, lane_bulk, op_read, 7, reader, 4096);
    const uint64_t after = queue(e, lane_small, op_read, 8, writer, 4096);
    const uint64_t closing = queue(e, lane_small, op_close, 8, writer, 0);
    assert(service_ready(e));
    expect(1, (unsigned[]){ lane_bulk }, (uint64_t[]){ read });
    assert(!e->uncached_nowait && !e->unsupported_nowait);

    hold_workers(e, 1);
    assert(service_ready(e));
    expect(0, NULL, NULL);
    assert(disk_owns(e, link_handle(e, 8, writer)));
    finish_workers(e);
    assert(service_ready(e));
    expect(2, (unsigned[]){ lane_bulk, lane_small }, (uint64_t[]){ write, after });
    assert(service_ready(e));
    expect(0, NULL, NULL);
    finish_workers(e);
    assert(service_ready(e));
    expect(1, (unsigned[]){ lane_small }, (uint64_t[]){ closing });
    assert(!queued(e));
}

// With every bulk reply slot taken, small requests on other descriptors are answered, and one queued behind a bulk
// write on its own descriptor still waits for that write. Freeing a bulk slot lets the bulk lane continue.
static void full_bulk_lane(const char *cached, const char *output)
{
    struct engine *e = make_engine();
    const uint32_t reader = add_handle(e, cached, 7, false, false);
    const uint32_t writer = add_handle(e, output, 8, true, false);
    for (unsigned slot = lane_slots; slot < wire_slots; slot++) e->lanes[lane_bulk].send[slot].used = true;
    const uint64_t bulk = queue(e, lane_bulk, op_read, 7, reader, bulk_bytes);
    const uint64_t write = queue(e, lane_bulk, op_write, 8, writer, 4096);
    const uint64_t small = queue(e, lane_small, op_read, 7, reader, 4096);
    const uint64_t truncate = queue(e, lane_small, op_truncate, 8, writer, 0);
    assert(service_ready(e));
    expect(1, (unsigned[]){ lane_small }, (uint64_t[]){ small });
    e->lanes[lane_bulk].send[lane_slots].used = false;
    assert(service_ready(e));
    expect(1, (unsigned[]){ lane_bulk }, (uint64_t[]){ bulk });
    e->lanes[lane_bulk].send[lane_slots].used = false;
    assert(service_ready(e));
    expect(0, NULL, NULL);
    finish_workers(e);
    assert(service_ready(e));
    expect(1, (unsigned[]){ lane_bulk }, (uint64_t[]){ write });
    finish_workers(e);
    assert(service_ready(e));
    expect(1, (unsigned[]){ lane_small }, (uint64_t[]){ truncate });
    assert(!queued(e));
}

// When both lanes have ready requests, they take turns, oldest first within each lane.
static void lanes_take_turns(const char *cached)
{
    struct engine *e = make_engine();
    const uint32_t reader = add_handle(e, cached, 7, false, false);
    uint64_t bulk[3], small[3];
    for (unsigned i = 0; i < 3; i++) bulk[i] = queue(e, lane_bulk, op_read, 7, reader, 4096);
    for (unsigned i = 0; i < 3; i++) small[i] = queue(e, lane_small, op_read, 7, reader, 4096);
    e->next_lane = lane_bulk;
    assert(service_ready(e));
    expect(6, (unsigned[]){ lane_bulk, lane_small, lane_bulk, lane_small, lane_bulk, lane_small },
        (uint64_t[]){ bulk[0], small[0], bulk[1], small[1], bulk[2], small[2] });
    release_sends(e);
}

// A gated read takes a worker even with its pages cached, and a second gated read on another descriptor takes the
// other. A cached read on a third descriptor is still answered while both are held.
static void gated_reads(const char *cached)
{
    struct engine *e = make_engine();
    const uint32_t first = add_handle(e, cached, 7, false, true);
    const uint32_t second = add_handle(e, cached, 8, false, true);
    const uint32_t plain = add_handle(e, cached, 9, false, false);
    const uint64_t one = queue(e, lane_bulk, op_read, 7, first, 4096);
    const uint64_t two = queue(e, lane_bulk, op_read, 8, second, 4096);
    const uint64_t three = queue(e, lane_bulk, op_read, 7, first, 4096);
    const uint64_t ready = queue(e, lane_small, op_read, 9, plain, 4096);
    assert(service_ready(e));
    assert(!idle_worker(e));
    expect(1, (unsigned[]){ lane_small }, (uint64_t[]){ ready });
    finish_workers(e);
    assert(service_ready(e));
    expect(2, (unsigned[]){ lane_bulk, lane_bulk }, (uint64_t[]){ one, two });
    finish_workers(e);
    assert(service_ready(e));
    expect(1, (unsigned[]){ lane_bulk }, (uint64_t[]){ three });
}

// A plain read whose RWF_NOWAIT attempt reports unsupported or unavailable falls back to a disk worker. The second
// case drops the cached page and then models the EAGAIN result a cold or uncached NOWAIT read can produce.
static void nowait_fallback(const char *cached)
{
    struct engine *e = make_engine();
    const uint32_t reader = add_handle(e, cached, 12, false, false);
    queue(e, lane_bulk, op_read, 12, reader, 4096);
    nowait_failure = EOPNOTSUPP;
    assert(service_ready(e));
    assert(e->unsupported_nowait == 1);
    assert(e->disk[0].work.waiting && e->disk[0].work.read);
    assert(link_handle(e, 12, reader)->active_reads == 1);
    nowait_failure = 0;

    e->disk[0].work.waiting = false;
    e->disk[0].work.done = true;
    link_handle(e, 12, reader)->active_reads--;
    assert(service_ready(e));
    assert(reply_count == 1);
    reply_count = 0;

    int fd = open(cached, O_RDONLY);
    assert(fd >= 0);
    assert(posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED) == 0);
    close(fd);
    queue(e, lane_bulk, op_read, 12, reader, 4096);
    nowait_failure = EAGAIN;
    assert(service_ready(e));
    assert(e->uncached_nowait == 1);
    assert(e->disk[0].work.waiting && e->disk[0].work.read);
    nowait_failure = 0;
}

// Two fallback reads on one descriptor occupy both workers. A third read waits for a free worker, while a write and
// close after them form barriers. Completing reads admits the replacement read, then the write, then the close.
static void concurrent_same_handle_reads(const char *cached)
{
    struct engine *e = make_engine();
    const uint32_t reader = add_handle(e, cached, 11, false, true);
    queue(e, lane_bulk, op_read, 11, reader, 4096);
    queue(e, lane_bulk, op_read, 11, reader, 4096);
    assert(service_ready(e));
    assert(reply_count == 0);
    assert(e->disk[0].work.waiting && e->disk[1].work.waiting);
    assert(link_handle(e, 11, reader)->active_reads == 2);

    queue(e, lane_bulk, op_read, 11, reader, 4096);
    queue(e, lane_small, op_write, 11, reader, 4096);
    queue(e, lane_small, op_close, 11, reader, 0);
    assert(service_ready(e));
    assert(reply_count == 0);
    assert(e->lanes[lane_bulk].incoming[2].arrived);
    assert(e->lanes[lane_small].incoming[0].arrived);
    assert(e->lanes[lane_small].incoming[1].arrived);

    /* Both active reads settle. The scheduler posts both replies and starts one replacement read. */
    for (unsigned w = 0; w < disk_workers; w++) {
        e->disk[w].work.waiting = false;
        e->disk[w].work.done = true;
        link_handle(e, 11, reader)->active_reads--;
    }
    assert(service_ready(e));
    assert(reply_count == 2);
    unsigned active_reads = 0;
    for (unsigned w = 0; w < disk_workers; w++)
        if (e->disk[w].work.waiting && e->disk[w].work.read) active_reads++;
    assert(active_reads == 1);
    assert(link_handle(e, 11, reader)->active_reads == 1);
    assert(e->lanes[lane_small].incoming[0].arrived);
    assert(e->lanes[lane_small].incoming[1].arrived);
}

static void release_after_mount_slot_reuse(const char *path)
{
    struct engine *e = calloc(1, sizeof(*e));
    assert(e);
    struct native_mount *slot = &e->mounts[0];
    int root = open(".", O_RDONLY | O_DIRECTORY);
    assert(root >= 0);
    *slot = (struct native_mount){ .scope = 5, .root = root, .deadline = 1 };
    reap_handles(e, 1);
    assert(slot->root == -1);

    const uint64_t budget_before = atomic_load(&open_files);
    const uint64_t deadline = UINT64_MAX - 1;
    int fd = open(path, O_RDONLY);
    assert(fd >= 0);
    assert(link_reserve_file());
    uint32_t id = 1;
    assert(!link_register(e, 5, &id, fd, false, false, deadline, false));

    root = open(".", O_RDONLY | O_DIRECTORY);
    assert(root >= 0);
    *slot = (struct native_mount){ .scope = 6, .root = root, .deadline = UINT64_MAX };
    const uint64_t handle_deadline = link_handle_deadline(link_handle(e, 5, id));
    link_release(e);
    const bool fd_closed = fcntl(fd, F_GETFD) == -1 && errno == EBADF;
    const uint64_t budget_left = atomic_load(&open_files) - budget_before;
    if (!fd_closed || e->descriptors || budget_left) {
        fprintf(stderr, "mount slot reuse after teardown: fd closed=%d, descriptors=%llu, reservations=%llu\n",
            fd_closed, (unsigned long long)e->descriptors, (unsigned long long)budget_left);
        abort();
    }
    assert(handle_deadline == deadline);
    free(e);
}

static void mapping_release(const char *path)
{
    enum { population = 4096 };
    const uint64_t owner = peer_locks_new_owner(), other = peer_locks_new_owner();
    for (uint32_t i = 1; i <= population; i++) {
        assert(peer_locks_claim_mapping(owner, i, 1, i, 1) == peer_locks_granted);
    }
    assert(peer_locks_claim_mapping(owner, population + 1, 1, 1, 1) == peer_locks_granted);
    int fd = open(path, O_RDONLY);
    assert(fd >= 0);
    const struct path_command command = { .operation = path_claim_mapping, .cache = 1 };
    struct path_result result = { 0 };
    char body[64];
    assert(path_execute(&command, -1, fd, 1, other, true, false, NULL, 0, 0, body, &result) == EBADF);
    assert(path_execute(&command, -1, fd, 1, other, false, false, NULL, 0, 0, body, &result) == EROFS);
    close(fd);

    claim_comparisons = 0;
    peer_locks_release_handle(other, 1);
    peer_locks_release_handle(owner, 1);
    assert(claim_comparisons > 0 && claim_comparisons < 64);
    assert(peer_locks_claim_mapping(other, 1, 1, 1, 1) == peer_locks_conflict);
    peer_locks_release_handle(owner, population + 1);
    assert(peer_locks_claim_mapping(other, 1, 1, 1, 1) == peer_locks_granted);
    peer_locks_release_handle(other, 1);
    for (uint32_t i = 2; i <= population; i++) peer_locks_release_handle(owner, i);
}

static void mapping_survives_idle_sweep(const char *path)
{
    struct engine *e = make_engine();
    struct native_mount *mount = &e->mounts[0];
    int root = open(".", O_RDONLY | O_DIRECTORY);
    assert(root >= 0);
    *mount = (struct native_mount){ .scope = 5, .root = root, .deadline = UINT64_MAX, .writable = true,
        .lock_owner = peer_locks_new_owner() };
    const uint32_t mapped = add_handle(e, path, mount->scope, true, false);
    const uint32_t idle = add_handle(e, path, mount->scope, true, false);
    struct handle *holder = link_handle(e, mount->scope, mapped);
    struct stat identity;
    assert(!fstat(holder->fd, &identity));
    const uint64_t other = peer_locks_new_owner();
    assert(peer_locks_claim_mapping(mount->lock_owner, mapped, identity.st_dev, identity.st_ino, 1) == peer_locks_granted);
    const uint64_t sweep = idle_handle_deadline(link_handle(e, mount->scope, idle));
    holder->holds_map_claim = true;
    reap_handles(e, sweep);
    assert(e->disk[0].work.handle == link_handle(e, mount->scope, idle));
    assert(link_handle(e, mount->scope, mapped) == holder);
    assert(peer_locks_claim_mapping(other, 1, identity.st_dev, identity.st_ino, 1) == peer_locks_conflict);

    close_handle(e, holder);
    assert(peer_locks_claim_mapping(other, 1, identity.st_dev, identity.st_ino, 1) == peer_locks_granted);
    peer_locks_release_handle(other, 1);
}

static struct native_mount *lapsing_mount(struct engine *e, uint64_t deadline, uint64_t lapse)
{
    struct native_mount *mount = &e->mounts[0];
    int root = open(".", O_RDONLY | O_DIRECTORY);
    assert(root >= 0);
    *mount = (struct native_mount){ .scope = 5, .root = root, .deadline = deadline, .lapse = lapse, .writable = true,
        .lock_owner = peer_locks_new_owner() };
    return mount;
}

// Past its deadline a mount holds requests without admitting them, until a renewal answers them or its end refuses them.
static void lapsed_mount_holds_requests(const char *path)
{
    const uint64_t second = 1000000000;
    enum { renewed, closed, ended } outcomes[] = { renewed, closed, ended };
    for (unsigned i = 0; i < sizeof(outcomes) / sizeof(outcomes[0]); i++) {
        struct engine *e = make_engine();
        struct native_mount *mount = lapsing_mount(e, now() + 60 * second, 15 * second);
        const uint32_t file = add_handle(e, path, mount->scope, false, false);
        // A no-wait read is refused while it would update the access time, so let a waiting read do that.
        char byte;
        assert(pread(link_handle(e, mount->scope, file)->fd, &byte, 1, 0) == 1);
        reply_count = 0;
        queue(e, lane_bulk, op_read, mount->scope, file, 4096);
        assert(service_ready(e) && reply_count == 1);
        assert(e->admissions.accepted == 1);

        mount->deadline = now() - 1;
        const uint64_t held = queue(e, lane_bulk, op_read, mount->scope, file, 4096);
        // A free worker does not make the held request runnable, and another mount's work goes on.
        assert(service_ready(e) && reply_count == 1);
        assert(!e->disk[0].work.waiting && !e->disk[1].work.waiting);
        queue(e, lane_small, op_echo, 0, 0, 8);
        assert(service_ready(e) && reply_count == 2);
        assert(e->admissions.accepted == 1);
        reap_handles(e, now());
        assert(mount->root >= 0 && !mount->expired && link_handle(e, mount->scope, file));

        if (outcomes[i] == renewed) assert(link_mount_renew(e, mount, now() + 60 * second));
        else if (outcomes[i] == closed) link_mount_close(e, mount);
        else mount->deadline = now() - 16 * second;
        release_sends(e);
        assert(service_ready(e) && reply_count == 3 && replies[2].id == held);
        assert(e->admissions.accepted == (outcomes[i] == renewed ? 2 : 1));
        assert(e->admissions.late == 0);
        if (outcomes[i] == renewed) continue;

        // Neither a revoked mount nor one past its limit comes back.
        assert(!link_mount_renew(e, mount, now() + 60 * second));
        reap_handles(e, now());
        assert(mount->expired);
        assert(e->disk[0].work.cleanup && e->disk[0].work.handle == link_handle(e, mount->scope, file));
    }
    reply_count = 0;
}

int main(int argc, char **argv)
{
    assert(argc == 3);
    lapsed_mount_holds_requests(argv[1]);
    release_after_mount_slot_reuse(argv[1]);
    mapping_release(argv[1]);
    mapping_survives_idle_sweep(argv[1]);
    // The cached file was just written, so its pages are in the page cache and RWF_NOWAIT reads them.
    busy_workers(argv[1], argv[2]);
    full_bulk_lane(argv[1], argv[2]);
    lanes_take_turns(argv[1]);
    gated_reads(argv[1]);
    nowait_fallback(argv[1]);
    concurrent_same_handle_reads(argv[1]);
    return 0;
}
