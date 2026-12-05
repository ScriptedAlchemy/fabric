// Prove guest RAM is usable across both hosts: map N MiB, fill one half from
// CPU 0 and the other from the last vCPU, then each thread verifies the half
// the other one wrote. Build: cc -std=c11 -O2 -static -pthread touch.c -o touch
#define _GNU_SOURCE
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <unistd.h>

static uint8_t *region;
static size_t half;
static pthread_barrier_t barrier;

struct job { int cpu, index; uint64_t mismatches; };

static uint64_t word(size_t offset) { return offset * 0x9e3779b97f4a7c15ull ^ 0x5bd1e995; }

static void *run(void *arg) {
    struct job *job = arg;
    cpu_set_t mask;
    CPU_ZERO(&mask);
    CPU_SET(job->cpu, &mask);
    if (sched_setaffinity(0, sizeof(mask), &mask) || sched_getcpu() != job->cpu) return (void *)1;
    // One 64-bit word per 4 KiB guest page in this thread's half.
    for (size_t o = job->index * half; o < (job->index + 1) * half; o += 4096) *(uint64_t *)(region + o) = word(o);
    pthread_barrier_wait(&barrier);
    size_t other = 1 - job->index;
    for (size_t o = other * half; o < (other + 1) * half; o += 4096)
        if (*(uint64_t *)(region + o) != word(o)) job->mismatches++;
    return NULL;
}

int main(int argc, char **argv) {
    size_t mib = argc > 1 ? strtoull(argv[1], NULL, 10) : 0;
    if (!mib) return 2;
    half = mib << 19;
    region = mmap(NULL, 2 * half, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
    if (region == MAP_FAILED) { perror("mmap"); return 1; }
    int last = (int)sysconf(_SC_NPROCESSORS_ONLN) - 1;
    struct job jobs[2] = {{0, 0, 0}, {last, 1, 0}};
    pthread_t threads[2];
    pthread_barrier_init(&barrier, NULL, 2);
    for (int i = 0; i < 2; i++) if (pthread_create(&threads[i], NULL, run, &jobs[i])) return 1;
    for (int i = 0; i < 2; i++) {
        void *status;
        if (pthread_join(threads[i], &status) || status) return 1;
    }
    printf("touched %zu MiB from CPUs 0 and %d, cross-checked %zu pages, mismatches %llu\n",
           mib, last, 2 * half / 4096, (unsigned long long)(jobs[0].mismatches + jobs[1].mismatches));
    return jobs[0].mismatches + jobs[1].mismatches ? 1 : 0;
}
