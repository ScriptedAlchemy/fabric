#define _DEFAULT_SOURCE
#include "memory.h"

#include <assert.h>
#include <errno.h>
#include <endian.h>
#include <linux/kvm.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

/* Exercise the same wire/ownership paths without requiring /dev/kvm. The
 * hardware test separately verifies actual vCPU writes appear in KVM's bitmap. */
static unsigned char guest_dirty[2][8];

int __wrap_ioctl(int fd, unsigned long operation, ...)
{
    int member = fd - 100;
    assert(member >= 0 && member < 2);
    va_list args;
    va_start(args, operation);
    if (operation == KVM_GET_DIRTY_LOG) {
        const struct kvm_dirty_log *log = va_arg(args, struct kvm_dirty_log *);
        memcpy(log->dirty_bitmap, guest_dirty[member], sizeof(guest_dirty[member]));
        memset(guest_dirty[member], 0, sizeof(guest_dirty[member]));
    } else {
        assert(operation == KVM_SET_USER_MEMORY_REGION);
    }
    va_end(args);
    return 0;
}

struct handoff {
    struct fabric_ram *source;
    int fd;
};

static void *write_snapshot(void *arg)
{
    struct handoff *w = arg;
    assert(fabric_ram_send(w->source, w->fd, false) == 0);
    return NULL;
}

static void exchange(struct fabric_ram *from, struct fabric_ram *to, size_t pages)
{
    int fds[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, fds) == 0);
    struct handoff w = {from, fds[0]};
    pthread_t sender;
    assert(pthread_create(&sender, NULL, write_snapshot, &w) == 0);
    assert(fabric_ram_receive(to, fds[1]) == 0);
    assert(pthread_join(sender, NULL) == 0);
    assert(to->active && !from->active && !to->failed && !from->failed);
    assert(to->generation == from->generation);
    assert(to->last_pages == pages && from->last_pages == pages);
    assert(memcmp(to->base, from->base, from->bytes) == 0);
    close(fds[0]);
    close(fds[1]);
}

int main(void)
{
    const size_t page = (size_t)sysconf(_SC_PAGESIZE);
    struct fabric_ram a, b;
    int pair[2];
    signal(SIGPIPE, SIG_IGN);
    assert(fabric_ram_open(&a, 100, 0, 1, page, true) < 0 && errno == EINVAL);
    assert(fabric_ram_open(&a, 100, 0, 0x40000000, page * 19, true) == 0);
    assert(fabric_ram_open(&b, 101, 0, a.gpa, a.bytes, false) == 0);
    assert(fabric_ram_mark(&b, 0, 1) < 0 && errno == EPERM);
    assert(fabric_ram_mark(&a, a.bytes - 1, 2) < 0 && errno == EINVAL);
    memset(a.base, 0x31, a.bytes);
    exchange(&a, &b, 19);
    ((unsigned char *)b.base)[page*18] = 0x18;
    guest_dirty[1][2] |= 1u << 2;
    memset((char *)b.base + page*4-1, 0x54, 2);
    assert(fabric_ram_mark(&b, page*4-1, 2) == 0);
    exchange(&b, &a, 3);
    exchange(&a, &b, 0);
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
    close(pair[0]);
    assert(fabric_ram_send(&b, pair[1], false) < 0);
    assert(!b.active && b.failed);
    assert(fabric_ram_receive(&a, pair[1]) < 0);
    assert(!a.active && a.failed);
    assert(fabric_ram_receive(&b, pair[1]) < 0 && errno == EPERM);
    close(pair[1]);
    assert(fabric_ram_close(&a) == 0);
    assert(fabric_ram_close(&b) == 0);

    assert(fabric_ram_open(&b, 100, 0, 0x40000000, page * 19, false) == 0);
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
    uint64_t malformed[6] = {0};
    assert(write(pair[0], malformed, sizeof(malformed)) == sizeof(malformed));
    assert(fabric_ram_receive(&b, pair[1]) < 0 && errno == EPROTO);
    assert(!b.active && b.failed);
    assert(fabric_ram_close(&b) == 0);
    close(pair[0]);
    close(pair[1]);
    assert(fabric_ram_open(&b, 100, 0, 0x40000000, page * 19, false) == 0);
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
    uint64_t header[] = {htobe64(UINT64_C(0x46414252414d0001)), htobe64(1), htobe64(b.gpa),
                         htobe64(b.bytes), htobe64(page), htobe64(1)};
    assert(write(pair[0], header, sizeof(header)) == sizeof(header));
    assert(write(pair[0], "xy", 2) == 2);
    assert(shutdown(pair[0], SHUT_WR) == 0);
    assert(fabric_ram_receive(&b, pair[1]) < 0 && errno == ECONNRESET);
    assert(!b.active && b.failed && !b.generation && memcmp(b.base, "xy", 2) == 0);
    assert(fabric_ram_receive(&b, pair[1]) < 0 && errno == EPERM);
    assert(fabric_ram_close(&b) == 0);
    close(pair[0]);
    close(pair[1]);
    puts("Full, dirty, clean and fenced memory handoffs passed.");
}
