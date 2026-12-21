#include "coherence.c"

#include <assert.h>
#include <signal.h>
#include <stdarg.h>
#include <sys/wait.h>

static unsigned continued;
static bool forbid_resume;

int __wrap_ioctl(int fd, unsigned long request, ...)
{
    (void)fd;
    if (forbid_resume)
        _exit(98);
    va_list args;
    va_start(args, request);
    assert(request == UFFDIO_CONTINUE);
    struct uffdio_continue *operation = va_arg(args, struct uffdio_continue *);
    operation->mapped = operation->range.len;
    ++continued;
    va_end(args);
    return 0;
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

int main(void)
{
    alarm(10);
    handoff();
    lost_page();
    full_member();
    quiet();
    return 0;
}
