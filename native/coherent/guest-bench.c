/* Measure what coherence costs inside one guest. Each round alternates its cases so drift favors neither.
 *
 *   coherent-guest-bench SAME_HOST_CPU_A SAME_HOST_CPU_B OTHER_HOST_CPU ROUNDS
 *
 * handoff: two threads take turns incrementing one word. Every turn needs the other CPU's last write.
 *          With one CPU per host, pass the same CPU twice to leave out the same-host case.
 * pass:    one thread increments a word in every cache line of a buffer it wrote last (owned), or that
 *          a CPU on the other host wrote last (moved). */
#define _GNU_SOURCE
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <time.h>

enum { TURNS = 4000, BYTES = 32 << 20, LINE = 64 };

static void check(int ok, const char *message)
{
    if (!ok) {
        fprintf(stderr, "coherent guest bench: %s\n", message);
        exit(1);
    }
}

static void pin(unsigned cpu)
{
    cpu_set_t mask;
    CPU_ZERO(&mask);
    CPU_SET(cpu, &mask);
    check(!sched_setaffinity(0, sizeof(mask), &mask) && sched_getcpu() == (int)cpu, "could not pin to a guest CPU");
}

static double seconds(void)
{
    struct timespec now;
    check(!clock_gettime(CLOCK_MONOTONIC, &now), "clock failed");
    return (double)now.tv_sec + (double)now.tv_nsec / 1e9;
}

struct turns {
    _Alignas(65536) _Atomic uint32_t word;
    _Alignas(65536) unsigned cpu;
};

static void take_turns(struct turns *turns, uint32_t parity)
{
    for (uint32_t turn = parity; turn < TURNS; turn += 2) {
        while (atomic_load_explicit(&turns->word, memory_order_acquire) != turn)
            __asm__ volatile("yield");
        atomic_store_explicit(&turns->word, turn + 1, memory_order_release);
    }
}

static void *second_player(void *arg)
{
    struct turns *turns = arg;
    pin(turns->cpu);
    take_turns(turns, 1);
    return NULL;
}

static double handoff(struct turns *turns, unsigned first, unsigned second)
{
    pin(first);
    atomic_store(&turns->word, 0);
    turns->cpu = second;
    pthread_t thread;
    double start = seconds();
    check(!pthread_create(&thread, NULL, second_player, turns), "could not start the second thread");
    take_turns(turns, 0);
    check(!pthread_join(thread, NULL), "join failed");
    double elapsed = seconds() - start;
    check(atomic_load(&turns->word) == TURNS, "turns were lost");
    return elapsed / TURNS * 1e6;
}

static void pass(uint64_t *buffer)
{
    for (size_t at = 0; at < BYTES / sizeof(*buffer); at += LINE / sizeof(*buffer))
        ++buffer[at];
}

static double timed_pass(uint64_t *buffer, unsigned writer, unsigned cpu, uint64_t *passes)
{
    pin(writer);
    pass(buffer);
    pin(cpu);
    double start = seconds();
    pass(buffer);
    double elapsed = seconds() - start;
    *passes += 2;
    for (size_t at = 0; at < BYTES / sizeof(*buffer); at += LINE / sizeof(*buffer))
        check(buffer[at] == *passes, "an increment was lost");
    return elapsed * 1e3;
}

int main(int argc, char **argv)
{
    check(argc == 5, "usage: SAME_HOST_CPU_A SAME_HOST_CPU_B OTHER_HOST_CPU ROUNDS");
    unsigned a = atoi(argv[1]), b = atoi(argv[2]), other = atoi(argv[3]), rounds = atoi(argv[4]);
    struct turns *turns = aligned_alloc(65536, sizeof(*turns));
    uint64_t *buffer = mmap(NULL, BYTES, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    check(turns && buffer != MAP_FAILED, "allocation failed");
    uint64_t passes = 0;
    for (unsigned round = 0; round < rounds; ++round) {
        double near = a == b ? -1 : handoff(turns, a, b), far = handoff(turns, a, other);
        double owned = timed_pass(buffer, a, a, &passes), moved = timed_pass(buffer, other, a, &passes);
        printf("{\"round\":%u,\"handoffUs\":{", round);
        if (a != b)
            printf("\"sameHost\":%.3f,", near);
        printf("\"crossHost\":%.3f},"
               "\"pass32MiBMs\":{\"owned\":%.3f,\"moved\":%.3f}}\n", far, owned, moved);
        fflush(stdout);
    }
    return 0;
}
