#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/futex.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

enum { INCREMENTS = 1024 };
struct shared {
    _Atomic uint32_t counter, phase, futex, filled;
    uint8_t *region[2];
    size_t length;
    unsigned cpu[2];
    char boot[2][37];
};

static void check(int ok, const char *message)
{
    if (!ok) {
        fprintf(stderr, "coherent guest probe: %s\n", message);
        exit(1);
    }
}

static void wait_for(struct shared *shared, uint32_t target)
{
    uint32_t observed;
    while ((observed = atomic_load(&shared->phase)) < target) {
        long result = syscall(SYS_futex, &shared->phase, FUTEX_WAIT_PRIVATE, observed,
                              &(struct timespec){.tv_sec = 30}, NULL, 0);
        check(result == 0 || errno == EAGAIN || errno == EINTR, "futex wait failed");
    }
}

static void advance(struct shared *shared, uint32_t phase)
{
    atomic_store(&shared->phase, phase);
    check(syscall(SYS_futex, &shared->phase, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0) >= 0,
          "futex wake failed");
}

static void wake_peer(struct shared *shared)
{
    for (unsigned attempt = 0; attempt < 3000; ++attempt) {
        long result = syscall(SYS_futex, &shared->futex, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
        check(result >= 0, "cross-CPU futex wake failed");
        if (result == 1)
            return;
        usleep(10000);
    }
    check(0, "peer never entered the futex wait");
}

static void pin(unsigned cpu)
{
    cpu_set_t mask;
    CPU_ZERO(&mask);
    CPU_SET(cpu, &mask);
    check(sched_setaffinity(0, sizeof(mask), &mask) == 0 && sched_getcpu() == (int)cpu,
          "could not run on the assigned guest CPU");
}

static void boot_id(char id[37])
{
    int fd = open("/proc/sys/kernel/random/boot_id", O_RDONLY | O_CLOEXEC);
    check(fd >= 0 && read(fd, id, 36) == 36 && close(fd) == 0, "could not read boot ID");
}

static uint8_t pattern(size_t page, unsigned member)
{
    return (uint8_t)(page * 31 + member * 71 + 1);
}

static void fill(struct shared *shared, unsigned member)
{
    uint8_t *region = mmap(NULL, shared->length, PROT_READ | PROT_WRITE,
                           MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    check(region != MAP_FAILED, "working set allocation failed");
    shared->region[member] = region;
    size_t page = (size_t)sysconf(_SC_PAGESIZE);
    for (size_t offset = 0; offset < shared->length; offset += page)
        memset(region + offset, pattern(offset / page, member), page);
    const volatile uint8_t *bytes = region;
    for (size_t offset = 0; offset < shared->length; offset += page)
        check(bytes[offset] == pattern(offset / page, member) &&
              bytes[offset + page - 1] == pattern(offset / page, member), "working set mismatch");
    /* Hosts fill at different speeds. The futex checks below start their deadlines together. */
    atomic_fetch_add(&shared->filled, 1);
    while (atomic_load(&shared->filled) < 2)
        usleep(10000);
}

static void check_peer(const struct shared *shared, unsigned member)
{
    const volatile uint8_t *bytes = shared->region[member];
    size_t page = (size_t)sysconf(_SC_PAGESIZE), last = shared->length - page;
    check(bytes[0] == pattern(0, member) &&
          bytes[last] == pattern(last / page, member), "remote heap read mismatch");
}

static void increment(struct shared *shared)
{
    for (unsigned i = 0; i < INCREMENTS; ++i)
        atomic_fetch_add(&shared->counter, 1);
}

static void *peer(void *arg)
{
    struct shared *shared = arg;
    pin(shared->cpu[1]);
    boot_id(shared->boot[1]);
    fill(shared, 1);
    long wake = syscall(SYS_futex, &shared->futex, FUTEX_WAIT_PRIVATE, 0,
                        &(struct timespec){.tv_sec = 30}, NULL, 0);
    check(wake == 0 && atomic_load(&shared->phase) == 1, "cross-CPU futex wait failed");
    increment(shared);
    check_peer(shared, 0);

    int fd = open("/tmp/coherent-file", O_RDWR | O_CLOEXEC);
    check(fd >= 0 && lseek(fd, 0, SEEK_END) == 1, "renamed file missing");
    char *file = mmap(NULL, 1, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    check(file != MAP_FAILED && *file == 'p', "file page cache mismatch");
    *file = 'q';
    check(msync(file, 1, MS_SYNC) == 0 && munmap(file, 1) == 0 && close(fd) == 0,
          "shared file write failed");
    advance(shared, 2);
    return NULL;
}

static unsigned number(const char *text, unsigned min, unsigned max)
{
    char *end;
    unsigned long value = strtoul(text, &end, 10);
    check(*text && !*end && value >= min && value <= max, "invalid numeric argument");
    return value;
}

int main(int argc, char **argv)
{
    if (argc < 4 || argc > 5) {
        fprintf(stderr, "usage: %s PRIMARY_CPU PEER_CPU WORKING_MIB_PER_THREAD [HOLD_SECONDS]\n", argv[0]);
        return 2;
    }
    struct shared *shared = calloc(1, sizeof(*shared));
    check(shared != NULL, "shared heap allocation failed");
    shared->cpu[0] = number(argv[1], 0, CPU_SETSIZE - 1);
    shared->cpu[1] = number(argv[2], 0, CPU_SETSIZE - 1);
    check(shared->cpu[0] != shared->cpu[1], "expected different guest CPUs");
    shared->length = (size_t)number(argv[3], 1, 262144) << 20;
    pin(shared->cpu[0]);
    boot_id(shared->boot[0]);
    pthread_t thread;
    check(pthread_create(&thread, NULL, peer, shared) == 0, "could not start peer thread");
    fill(shared, 0);
    int fd = open("/tmp/coherent-file.new", O_CREAT | O_EXCL | O_RDWR | O_CLOEXEC, 0600);
    check(fd >= 0 && write(fd, "p", 1) == 1 &&
          rename("/tmp/coherent-file.new", "/tmp/coherent-file") == 0, "rename failed");
    atomic_store(&shared->phase, 1);
    wake_peer(shared);
    increment(shared);
    wait_for(shared, 2);
    check(pthread_join(thread, NULL) == 0, "peer join failed");
    check_peer(shared, 1);
    char written;
    check(pread(fd, &written, 1, 0) == 1 && written == 'q' &&
          close(fd) == 0 && unlink("/tmp/coherent-file") == 0, "peer's mapped write was not visible");
    check(atomic_load(&shared->counter) == 2 * INCREMENTS, "shared atomic counter mismatch");
    check(strcmp(shared->boot[0], shared->boot[1]) == 0, "threads saw different boots");
    printf("coherent pass boot=%s cpus=%u,%u atomic=%u futex=ok file=ok workingBytes=%zu\n",
           shared->boot[0], shared->cpu[0], shared->cpu[1], atomic_load(&shared->counter),
           shared->length * 2);
    fflush(stdout);
    if (argc == 5)
        sleep(number(argv[4], 1, 120));
    return 0;
}
