#include "coherence.c"

#include <assert.h>
#include <signal.h>
#include <stdarg.h>
#include <sys/uio.h>
#include <sys/wait.h>

static unsigned continued;
static bool forbid_resume;

/* The test's stand-in for each guest mapping. Pagers without a view keep the plain CONTINUE stub. */
enum access { UNMAPPED, READABLE, WRITABLE };
struct view { uint8_t *guest, *alias; size_t page; enum access access; int faults; };
static struct view views[2];
static uint8_t current; /* Every byte of the newest page contents. */
static size_t send_limit;
static pthread_mutex_t model = PTHREAD_MUTEX_INITIALIZER;

/* A lane made of a packet socket, with a queue shorter than a burst. */
struct fabric_lane { int packets; size_t page; uint8_t bytes[65536 + 8]; ssize_t size; bool finished, forged; };

int fabric_lane_open(struct fabric_lane **out, int stream, size_t page) { (void)stream; (void)page; *out = NULL; return 0; }
int fabric_lane_fd(const struct fabric_lane *lane) { return lane->packets; }
int fabric_lane_arm(struct fabric_lane *lane) { (void)lane; return 0; }
int fabric_lane_finish(struct fabric_lane *lane) { lane->finished = true; return 0; }
void fabric_lane_close(struct fabric_lane *lane) { (void)lane; }

int fabric_lane_send(struct fabric_lane *lane, uint32_t op, uint32_t page, const void *body, size_t length)
{
    uint32_t header[2] = {op, page};
    struct iovec iov[2] = {{header, sizeof(header)}, {(void *)body, length}};
    ssize_t n = writev(lane->packets, iov, length ? 2 : 1);
    return n < 0 ? (errno == EAGAIN ? 0 : -1) : 1;
}

int fabric_lane_next(struct fabric_lane *lane, struct fabric_message *message)
{
    lane->size = recv(lane->packets, lane->bytes, sizeof(lane->bytes), MSG_DONTWAIT);
    if (lane->size < 8)
        return lane->size < 0 && errno == EAGAIN ? 0 : -1;
    memcpy(message, lane->bytes, 8);
    message->length = (size_t)lane->size - 8;
    return 1;
}

int fabric_lane_take(struct fabric_lane *lane, void *body)
{
    if (lane->forged)
        return fail(EBADMSG);
    if (lane->size > 8)
        memcpy(body, lane->bytes + 8, (size_t)lane->size - 8);
    return 0;
}

int __real_madvise(void *address, size_t length, int advice);
ssize_t __real_sendmsg(int fd, const struct msghdr *message, int flags);

static struct view *view_at(const void *guest)
{
    for (size_t i = 0; i < 2; ++i)
        if (views[i].guest && views[i].guest == guest)
            return &views[i];
    return NULL;
}

static void assert_page(const uint8_t *bytes, size_t page, uint8_t value)
{
    for (size_t i = 0; i < page; ++i)
        assert(bytes[i] == value);
}

static void set_access(struct view *view, enum access access)
{
    view->access = access;
    /* A writer excludes every other mapping, including a reader's. */
    assert(views[0].access != WRITABLE || views[1].access == UNMAPPED);
    assert(views[1].access != WRITABLE || views[0].access == UNMAPPED);
}

int __wrap_madvise(void *address, size_t length, int advice)
{
    if (advice == MADV_DONTNEED) {
        pthread_mutex_lock(&model);
        struct view *view = view_at(address);
        if (view)
            set_access(view, UNMAPPED);
        pthread_mutex_unlock(&model);
    }
    return __real_madvise(address, length, advice);
}

ssize_t __wrap_sendmsg(int fd, const struct msghdr *message, int flags)
{
    if (!send_limit)
        return __real_sendmsg(fd, message, flags);
    struct iovec iov[2];
    struct msghdr part = {.msg_iov = iov};
    size_t left = send_limit;
    assert(message->msg_iovlen <= 2);
    for (size_t i = 0; i < message->msg_iovlen && left; ++i) {
        iov[i] = message->msg_iov[i];
        if (iov[i].iov_len > left)
            iov[i].iov_len = left;
        left -= iov[i].iov_len;
        ++part.msg_iovlen;
    }
    return __real_sendmsg(fd, &part, flags);
}

int __wrap_ioctl(int fd, unsigned long request, ...)
{
    (void)fd;
    if (forbid_resume)
        _exit(98);
    va_list args;
    va_start(args, request);
    void *argument = va_arg(args, void *);
    va_end(args);
    int result = 0;
    pthread_mutex_lock(&model);
    if (request == UFFDIO_WRITEPROTECT) {
        struct uffdio_writeprotect *operation = argument;
        struct view *view = view_at((void *)(uintptr_t)operation->range.start);
        assert(view && !operation->mode);
        if (view->access == READABLE)
            set_access(view, WRITABLE);
    } else {
        assert(request == UFFDIO_CONTINUE);
        struct uffdio_continue *operation = argument;
        struct view *view = view_at((void *)(uintptr_t)operation->range.start);
        if (view && view->access != UNMAPPED) {
            errno = EEXIST;
            result = -1;
        } else {
            if (view) {
                assert_page(view->alias, view->page, current);
                set_access(view, operation->mode & UFFDIO_CONTINUE_MODE_WP ? READABLE : WRITABLE);
            }
            operation->mapped = operation->range.len;
            ++continued;
        }
    }
    pthread_mutex_unlock(&model);
    return result;
}

static struct fabric_coherence fixture(int socket, uint8_t location)
{
    size_t page = (size_t)sysconf(_SC_PAGESIZE);
    int backing = memfd_create("coherent-pager-test", MFD_CLOEXEC);
    assert(backing >= 0 && ftruncate(backing, page) == 0);
    uint8_t *guest = mmap(NULL, page, PROT_READ | PROT_WRITE, MAP_SHARED, backing, 0);
    uint8_t *alias = mmap(NULL, page, PROT_READ | PROT_WRITE, MAP_SHARED, backing, 0);
    assert(guest != MAP_FAILED && alias != MAP_FAILED && close(backing) == 0);
    uint8_t *state = malloc(1), *backed = calloc(1, 1), *zero = calloc(page, 1);
    assert(state && backed && zero);
    *state = location;
    int stop = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
    assert(stop >= 0);
    return (struct fabric_coherence){
        .stream = socket, .uffd = -1, .stop = stop, .page = page, .pages = 1, .bytes = page,
        .guest = guest, .alias = alias, .location = state, .backed = backed, .zero = zero,
        .max_backed = 1,
    };
}

static void dispose(struct fabric_coherence *pager)
{
    if (pager->stream >= 0)
        assert(close(pager->stream) == 0);
    assert(close(pager->stop) == 0);
    assert(munmap(pager->guest, pager->page) == 0 && munmap(pager->alias, pager->page) == 0);
    free(pager->location);
    free(pager->backed);
    free(pager->zero);
}

static void handoff(void)
{
    int links[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, links) == 0);
    struct fabric_coherence owner = fixture(links[0], OWNED);
    struct fabric_coherence reader = fixture(links[1], WANT_WRITE);
    assert(reserve_backing(&owner, 0) == 0);
    memset(owner.guest, 0x93, owner.page);
    enqueue(&reader, GET_WRITE, 0);
    assert(send_frame(&reader) == 0 && receive_frame(&owner) == 0);
    assert(*owner.location == NO_COPY && continued == 0);
    assert(send_frame(&owner) == 0);
    unsigned char resident;
    assert(mincore(owner.alias, owner.page, &resident) == 0 && !(resident & 1));
    assert(owner.stats.discarded_pages == 1);
    assert(receive_frame(&reader) == 0 && continued == 0);
    assert(receive_frame(&reader) == 0 && continued == 1);
    assert(*reader.location == OWNED && reader.stats.pages_received == 1);
    for (size_t i = 0; i < reader.page; ++i)
        assert(reader.guest[i] == 0x93);
    dispose(&owner);
    dispose(&reader);
}

static void lost_page(void)
{
    int links[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, links) == 0);
    struct fabric_coherence reader = fixture(links[0], WANT_WRITE);
    pid_t child = fork();
    assert(child >= 0);
    if (child == 0) {
        close(links[1]);
        forbid_resume = true;
        pager_loop(&reader);
        _exit(99);
    }
    close(links[0]);
    struct header header = {htonl(DATA), htonl(0)};
    assert(write(links[1], &header, sizeof(header)) == sizeof(header));
    assert(write(links[1], "partial", 7) == 7 && close(links[1]) == 0);
    int status;
    assert(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 125);
    reader.stream = -1;
    dispose(&reader);
}

static void full_member(void)
{
    int links[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, links) == 0);
    struct fabric_coherence reader = fixture(links[0], WANT_WRITE);
    reader.max_backed = 0;
    struct header header = {htonl(DATA), htonl(0)};
    assert(write(links[1], &header, sizeof(header)) == sizeof(header));
    assert(receive_frame(&reader) == 0 && receive_frame(&reader) == -1 && errno == ENOSPC);
    assert(!reader.backed_pages && *reader.location == WANT_WRITE && continued == 1);
    close(links[1]);
    dispose(&reader);
}

static void quiet(void)
{
    int links[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, links) == 0);
    struct fabric_coherence first = fixture(links[0], OWNED);
    struct fabric_coherence second = fixture(links[1], WANT_WRITE);
    enqueue(&second, GET_WRITE, 0);
    pthread_t a, b;
    assert(pthread_create(&a, NULL, pager_loop, &first) == 0);
    assert(pthread_create(&b, NULL, pager_loop, &second) == 0);
    assert(eventfd_write(first.stop, 1) == 0 && eventfd_write(second.stop, 1) == 0);
    assert(pthread_join(a, NULL) == 0 && pthread_join(b, NULL) == 0);
    assert(first.peer_done && second.peer_done && *second.location == OWNED);
    dispose(&first);
    dispose(&second);
}

/* pair[0] is the primary, whose upgrade wins a tie. */
static void share(struct fabric_coherence pair[2], uint8_t first, uint8_t second, uint8_t value)
{
    int links[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, links) == 0);
    memset(views, 0, sizeof(views));
    current = value;
    for (size_t i = 0; i < 2; ++i) {
        uint8_t location = i ? second : first;
        pair[i] = fixture(links[i], location);
        pair[i].primary = i == 0;
        pair[i].read_sharing = true;
        int faults[2];
        assert(pipe(faults) == 0);
        pair[i].uffd = faults[0];
        views[i] = (struct view){pair[i].guest, pair[i].alias, pair[i].page, UNMAPPED, faults[1]};
        if (location == NO_COPY)
            continue;
        assert(reserve_backing(&pair[i], 0) == 0);
        memset(pair[i].alias, value, pair[i].page);
        views[i].access = location == OWNED ? WRITABLE : READABLE;
    }
}

static void release_pair(struct fabric_coherence pair[2])
{
    for (size_t i = 0; i < 2; ++i) {
        assert(close(views[i].faults) == 0 && close(pair[i].uffd) == 0);
        assert(!pair[i].head);
        dispose(&pair[i]);
    }
    memset(views, 0, sizeof(views));
}

static void fault(struct fabric_coherence pair[2], size_t member, bool write_access)
{
    struct uffd_msg message = {.event = UFFD_EVENT_PAGEFAULT};
    message.arg.pagefault.address = (uintptr_t)pair[member].guest + 5;
    message.arg.pagefault.flags = write_access ? UFFD_PAGEFAULT_FLAG_WRITE : 0;
    assert(write(views[member].faults, &message, sizeof(message)) == sizeof(message));
    assert(handle_fault(&pair[member]) == 0);
}

static void guest_write(size_t member, uint8_t value)
{
    assert(views[member].access == WRITABLE);
    current = value;
    memset(views[member].guest, value, views[member].page);
}

/* Move the oldest queued frame, whole, from one member to the other. */
static void deliver(struct fabric_coherence pair[2], size_t from, enum operation op)
{
    struct fabric_coherence *sender = &pair[from], *receiver = &pair[!from];
    struct frame *frame = sender->head;
    assert(frame && ntohl(frame->header.op) == op);
    while (sender->head == frame)
        assert(send_frame(sender) == 0);
    do
        assert(receive_frame(receiver) == 0);
    while (receiver->received);
}

static void competing_upgrades(size_t first)
{
    struct fabric_coherence pair[2];
    share(pair, SHARED, SHARED, 0x11);
    fault(pair, 0, true);
    fault(pair, 1, true);
    assert(*pair[0].location == UPGRADING && *pair[1].location == UPGRADING);
    deliver(pair, first, UPGRADE);
    deliver(pair, !first, UPGRADE);
    assert(*pair[0].location == UPGRADING && !pair[0].head);
    assert(*pair[1].location == WANT_WRITE && views[1].access == UNMAPPED);
    assert(views[0].access == READABLE);
    deliver(pair, 1, GRANT);
    assert(*pair[0].location == OWNED && pair[1].backed_pages == 0);
    guest_write(0, 0x22);
    deliver(pair, 1, GET_WRITE);
    assert(*pair[0].location == NO_COPY && views[0].access == UNMAPPED);
    deliver(pair, 0, DATA);
    assert(*pair[1].location == OWNED && pair[0].backed_pages == 0);
    guest_write(1, 0x33);
    assert(pair[0].stats.upgrades == 1 && pair[1].stats.upgrades == 1);
    release_pair(pair);
}

static void write_during_read_data(size_t owner, bool partial)
{
    struct fabric_coherence pair[2];
    share(pair, owner ? NO_COPY : OWNED, owner ? OWNED : NO_COPY, 0x44);
    fault(pair, !owner, false);
    deliver(pair, !owner, GET_READ);
    assert(*pair[owner].location == SHARED && views[owner].access == UNMAPPED);
    if (partial) {
        send_limit = sizeof(struct header) + pair[owner].page / 2;
        assert(send_frame(&pair[owner]) == 0 && pair[owner].head->offset == send_limit);
        send_limit = 0;
        unsigned before = continued;
        assert(receive_frame(&pair[!owner]) == 0 && receive_frame(&pair[!owner]) == 0);
        assert(pair[!owner].received == sizeof(struct header) + pair[owner].page / 2);
        assert(continued == before && views[!owner].access == UNMAPPED);
    }
    fault(pair, owner, true);
    assert(*pair[owner].location == UPGRADING && views[owner].access == UNMAPPED);
    deliver(pair, owner, READ_DATA);
    assert(*pair[!owner].location == SHARED && views[!owner].access == READABLE);
    deliver(pair, owner, UPGRADE);
    assert(*pair[!owner].location == NO_COPY && views[!owner].access == UNMAPPED);
    deliver(pair, !owner, GRANT);
    guest_write(owner, 0x55);
    fault(pair, !owner, false);
    deliver(pair, !owner, GET_READ);
    deliver(pair, owner, READ_DATA);
    assert(*pair[!owner].location == SHARED && views[!owner].access == READABLE);
    release_pair(pair);
}

static void request_after_grant(size_t writer, bool write_access)
{
    struct fabric_coherence pair[2];
    share(pair, SHARED, SHARED, 0x66);
    fault(pair, writer, true);
    deliver(pair, writer, UPGRADE);
    /* The old reader asks again while its GRANT is still queued. */
    fault(pair, !writer, write_access);
    assert(*pair[!writer].location == (write_access ? WANT_WRITE : WANT_READ));
    deliver(pair, !writer, GRANT);
    assert(pair[!writer].backed_pages == 0);
    guest_write(writer, 0x77);
    deliver(pair, !writer, write_access ? GET_WRITE : GET_READ);
    deliver(pair, writer, write_access ? DATA : READ_DATA);
    assert(*pair[!writer].location == (write_access ? OWNED : SHARED));
    assert(*pair[writer].location == (write_access ? NO_COPY : SHARED));
    assert(views[!writer].access == (write_access ? WRITABLE : READABLE));
    release_pair(pair);
}

/* Stop both members with upgrades outstanding. late_primary holds the primary until the peer has sent QUIET. */
static void quiet_upgrade(bool primary, bool peer, bool late_primary, size_t owner)
{
    struct fabric_coherence pair[2];
    share(pair, SHARED, SHARED, 0x88);
    if (primary)
        fault(pair, 0, true);
    if (peer)
        fault(pair, 1, true);
    if (!late_primary) {
        /* Each UPGRADE is on the wire before either loop sees its stop event. */
        for (size_t i = 0; i < 2; ++i)
            if (pair[i].head)
                assert(send_frame(&pair[i]) == 0 && !pair[i].head);
    }
    pthread_t threads[2];
    assert(eventfd_write(pair[0].stop, 1) == 0 && eventfd_write(pair[1].stop, 1) == 0);
    assert(pthread_create(&threads[1], NULL, pager_loop, &pair[1]) == 0);
    if (late_primary) {
        struct header sent[2];
        /* A peek can return after the first frame, even with MSG_WAITALL. */
        while (recv(pair[0].stream, sent, sizeof(sent), MSG_PEEK) != sizeof(sent))
            sched_yield();
        assert(ntohl(sent[0].op) == UPGRADE && ntohl(sent[1].op) == QUIET);
    }
    assert(pthread_create(&threads[0], NULL, pager_loop, &pair[0]) == 0);
    assert(pthread_join(threads[0], NULL) == 0 && pthread_join(threads[1], NULL) == 0);
    assert(pair[0].peer_done && pair[1].peer_done);
    assert(*pair[owner].location == OWNED && *pair[!owner].location == NO_COPY);
    assert(pair[owner].backed_pages == 1 && pair[!owner].backed_pages == 0);
    assert_page(pair[owner].alias, pair[owner].page, current);
    release_pair(pair);
}

static void lane_pair(struct fabric_coherence pair[2], struct fabric_lane lanes[2])
{
    int packets[2];
    assert(socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK, 0, packets) == 0);
    for (size_t i = 0; i < 2; ++i) {
        lanes[i] = (struct fabric_lane){.packets = packets[i]};
        pair[i].lane = &lanes[i];
    }
}

/* Both pager loops run over the lane while each guest writes the page in turn. */
static void lane_turns(void)
{
    struct fabric_coherence pair[2];
    static struct fabric_lane lanes[2];
    share(pair, OWNED, NO_COPY, 0x21);
    lane_pair(pair, lanes);
    pthread_t threads[2];
    for (size_t i = 0; i < 2; ++i)
        assert(pthread_create(&threads[i], NULL, pager_loop, &pair[i]) == 0);
    for (unsigned turn = 1; turn <= 200; ++turn) {
        size_t member = turn % 2;
        struct uffd_msg message = {.event = UFFD_EVENT_PAGEFAULT};
        message.arg.pagefault.address = (uintptr_t)pair[member].guest;
        message.arg.pagefault.flags = turn % 3 ? UFFD_PAGEFAULT_FLAG_WRITE : 0;
        for (bool writable = false; !writable;) {
            assert(write(views[member].faults, &message, sizeof(message)) == sizeof(message));
            enum access access = UNMAPPED;
            while (access == UNMAPPED || (access == READABLE && message.arg.pagefault.flags)) {
                sched_yield();
                pthread_mutex_lock(&model);
                access = views[member].access;
                pthread_mutex_unlock(&model);
            }
            writable = access == WRITABLE;
            message.arg.pagefault.flags = UFFD_PAGEFAULT_FLAG_WRITE;
        }
        pthread_mutex_lock(&model);
        assert_page(pair[member].guest, pair[member].page, current);
        guest_write(member, (uint8_t)turn);
        pthread_mutex_unlock(&model);
    }
    assert(eventfd_write(pair[0].stop, 1) == 0 && eventfd_write(pair[1].stop, 1) == 0);
    for (size_t i = 0; i < 2; ++i)
        assert(pthread_join(threads[i], NULL) == 0 && lanes[i].finished);
    /* The slower loop still reads its lane after the faster one has ended. */
    for (size_t i = 0; i < 2; ++i)
        assert(close(lanes[i].packets) == 0);
    release_pair(pair);
}

/* A forged page, an unrequested page, a short page and a peer that vanished must each end the worker. */
static void lane_failures(void)
{
    enum { FORGED, UNREQUESTED, SHORT, GONE, CASES };
    for (int kind = 0; kind < CASES; ++kind) {
        struct fabric_coherence pair[2];
        static struct fabric_lane lanes[2];
        share(pair, OWNED, WANT_WRITE, 0x31);
        lane_pair(pair, lanes);
        pid_t child = fork();
        assert(child >= 0);
        if (!child) {
            forbid_resume = true;
            lanes[1].forged = kind == FORGED;
            if (kind == UNREQUESTED)
                *pair[1].location = NO_COPY;
            if (kind != GONE)
                assert(fabric_lane_send(&lanes[0], DATA, 0, pair[0].alias, kind == SHORT ? 8 : pair[0].page) == 1);
            assert(shutdown(pair[0].stream, SHUT_WR) == 0 || kind != GONE);
            pager_loop(&pair[1]);
            _exit(99);
        }
        int status;
        assert(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 125);
        assert(close(lanes[0].packets) == 0 && close(lanes[1].packets) == 0);
        release_pair(pair);
    }
}

int main(void)
{
    alarm(10);
    handoff();
    lost_page();
    full_member();
    quiet();
    for (size_t member = 0; member < 2; ++member) {
        competing_upgrades(member);
        for (int variant = 0; variant < 2; ++variant) {
            write_during_read_data(member, variant);
            request_after_grant(member, variant);
        }
    }
    quiet_upgrade(true, false, false, 0);
    quiet_upgrade(false, true, false, 1);
    /* The peer yields its tied upgrade, then either asks for the page again or has already stopped. */
    quiet_upgrade(true, true, false, 1);
    quiet_upgrade(true, true, true, 0);
    lane_turns();
    lane_failures();
    return 0;
}
