/* Prints elapsed milliseconds, finishing CPUs for writers, and the result sum.
 * Checks pinned CPU affinity and exits successfully only if the sum is correct.
 * On AArch64 Linux: cc -std=c11 -O2 -static -pthread locality.c -o locality */
#define _GNU_SOURCE
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

enum { page_bytes = 65536, scan_pages = 256, iterations = 50000 };
static void pin(int cpu) {
    cpu_set_t mask;
    CPU_ZERO(&mask);
    if (cpu < 0) {
        long online = sysconf(_SC_NPROCESSORS_ONLN);
        if (online < 1 || online > CPU_SETSIZE) exit(2);
        for (int i = 0; i < online; ++i) CPU_SET(i, &mask);
    } else CPU_SET(cpu, &mask);
    if (sched_setaffinity(0, sizeof(mask), &mask) || (cpu >= 0 && sched_getcpu() != cpu)) exit(2);
}

static double milliseconds(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now)) exit(3);
    return now.tv_sec * 1000.0 + now.tv_nsec / 1e6;
}

struct writer {
    int cpu;
    atomic_uint *counter;
    pthread_barrier_t *start;
    int finished_on;
};

static void *write_counter(void *arg) {
    struct writer *worker = arg;
    pin(worker->cpu);
    pthread_barrier_wait(worker->start);
    for (unsigned i = 0; i < iterations; ++i) atomic_fetch_add(worker->counter, 1);
    worker->finished_on = sched_getcpu();
    return NULL;
}

int main(int argc, char **argv) {
    if (argc != 3) return 1;
    const char *mode = argv[1];
    int cpu = atoi(argv[2]);
    if ((cpu < 1 && cpu != -1) || cpu >= sysconf(_SC_NPROCESSORS_ONLN) || cpu >= CPU_SETSIZE) return 1;
    pin(0);
    unsigned observed, expected;
    double begin;
    if (!strcmp(mode, "sequential") || !strcmp(mode, "permuted")) {
        volatile uint32_t *data = aligned_alloc(page_bytes, scan_pages * page_bytes);
        if (!data) return 1;
        for (unsigned i = 0; i < scan_pages; ++i) data[i * (page_bytes / 4)] = i + 1;
        pin(cpu);
        observed = 0;
        expected = scan_pages * (scan_pages + 1) / 2;
        begin = milliseconds();
        for (unsigned i = 0; i < scan_pages; ++i) {
            unsigned page = mode[0] == 's' ? i : i * 97 % scan_pages;
            observed += data[page * (page_bytes / 4)];
        }
        printf("kernelMs=%.3f ", milliseconds() - begin);
        free((void *)data);
    } else {
        atomic_uint *data = aligned_alloc(page_bytes, 2 * page_bytes);
        if (!data) return 1;
        size_t offset;
        if (!strcmp(mode, "shared")) offset = 0;
        else if (!strcmp(mode, "adjacent")) offset = 1;
        else if (!strcmp(mode, "separated")) offset = page_bytes / sizeof(*data);
        else return 1;
        atomic_init(data, 0);
        if (offset) atomic_init(data + offset, 0);
        pthread_barrier_t barrier;
        if (pthread_barrier_init(&barrier, NULL, 2)) return 1;
        struct writer writers[] = {{cpu < 0 ? -1 : 0, data, &barrier, -1}, {cpu, data + offset, &barrier, -1}};
        pthread_t peer;
        if (pthread_create(&peer, NULL, write_counter, &writers[1])) return 1;
        begin = milliseconds();
        write_counter(&writers[0]);
        if (pthread_join(peer, NULL)) return 1;
        printf("kernelMs=%.3f ", milliseconds() - begin);
        printf("cpus=%d,%d ", writers[0].finished_on, writers[1].finished_on);
        observed = atomic_load(data);
        if (offset) observed += atomic_load(data + offset);
        expected = 2 * iterations;
        pthread_barrier_destroy(&barrier);
        free(data);
    }
    printf("sum=%u\n", observed);
    return observed == expected ? 0 : 1;
}
