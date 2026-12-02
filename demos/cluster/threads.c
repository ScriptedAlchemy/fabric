#define _GNU_SOURCE
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdio.h>
#include <unistd.h>
#include <stdlib.h>

struct work {
    int cpu;
    atomic_uint *counter;
};

static void *increment(void *arg) {
    struct work *work = arg;
    cpu_set_t mask;
    CPU_ZERO(&mask);
    CPU_SET(work->cpu, &mask);
    if (sched_setaffinity(0, sizeof(mask), &mask) || sched_getcpu() != work->cpu)
        return (void *)1;
    for (unsigned i = 0; i < 1024; i++)
        atomic_fetch_add(work->counter, 1);
    return NULL;
}

int main(void) {
    atomic_uint *counter = malloc(sizeof(*counter));
    if (!counter) return 1;
    atomic_init(counter, 0);
    pthread_t threads[2];
    int peer_cpu = (int)sysconf(_SC_NPROCESSORS_ONLN) - 1;
    if (peer_cpu < 1 || peer_cpu >= CPU_SETSIZE) return 1;
    struct work jobs[2] = {{0, counter}, {peer_cpu, counter}};
    for (int i = 0; i < 2; i++)
        if (pthread_create(&threads[i], NULL, increment, &jobs[i])) return 1;
    for (int i = 0; i < 2; i++) {
        void *status;
        if (pthread_join(threads[i], &status) || status) return 1;
    }
    unsigned observed = atomic_load(counter);
    free(counter);
    printf("CPUs 0 and %d updated one heap counter to %u\n", peer_cpu, observed);
    return observed == 2048 ? 0 : 1;
}
