/* Run with a connected, authenticated Fabric stream on fd 0. */
#include "coherence.h"
#include "memory.h"
#include "vcpu.h"

#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { CORES = 20, RAM_SIZE = 2 * 1024 * 1024, COUNTER = 0x10000 };
static const uint64_t ram_gpa = 0x40000000;
extern const unsigned char fabric_vcpu_probe_start[], fabric_vcpu_probe_end[];

static void die(const char *operation)
{
    perror(operation);
    exit(EXIT_FAILURE);
}

static void *run_core(void *arg)
{
    struct fabric_vcpu *cpu = arg;
    while (fabric_vcpu_run(cpu) < 0) {
        if (errno != EINTR) die("KVM_RUN");
    }
    const struct kvm_run *run = cpu->run;
    uint32_t report;
    if (run->exit_reason != KVM_EXIT_MMIO || !run->mmio.is_write ||
        run->mmio.phys_addr != 0x10000000 || run->mmio.len != sizeof(report)) {
        fprintf(stderr, "vCPU %u unexpected KVM exit %u\n", cpu->id, run->exit_reason);
        exit(EXIT_FAILURE);
    }
    memcpy(&report, run->mmio.data, sizeof(report));
    if (report != cpu->id) {
        fprintf(stderr, "vCPU %u reported guest ordinal %u\n", cpu->id, report);
        exit(EXIT_FAILURE);
    }
    return NULL;
}

static void checked_count(const void *base, unsigned expected)
{
    uint32_t value;
    memcpy(&value, (const char *)base + COUNTER, sizeof(value));
    if (value != expected) {
        fprintf(stderr, "counter %u, expected %u\n", value, expected);
        exit(EXIT_FAILURE);
    }
}

static void run_vcpus(struct fabric_kvm *vm, bool primary, uint64_t pc)
{
    struct fabric_vcpu cpus[CORES];
    pthread_t threads[CORES];
    for (unsigned i = 0; i < CORES; ++i) {
        unsigned id = primary ? i : CORES + i;
        if (fabric_vcpu_open(vm, &cpus[i], id) < 0 || fabric_vcpu_boot(&cpus[i], pc, id) < 0)
            die("initialize vCPU");
    }
    for (unsigned i = 0; i < CORES; ++i) {
        int error = pthread_create(&threads[i], NULL, run_core, &cpus[i]);
        if (error) { errno = error; die("start vCPU thread"); }
    }
    for (unsigned i = 0; i < CORES; ++i) {
        int error = pthread_join(threads[i], NULL);
        if (error) { errno = error; die("join vCPU thread"); }
        fabric_vcpu_close(&cpus[i]);
    }
}

static void handoff(struct fabric_kvm *vm, bool primary, size_t bytes)
{
    struct fabric_ram ram;
    if (fabric_ram_open(&ram, vm->vm_fd, 0, ram_gpa, RAM_SIZE, primary) < 0)
        die("map guest RAM");
    if (primary) {
        memcpy(ram.base, fabric_vcpu_probe_start, bytes);
        if (fabric_ram_mark(&ram, 0, bytes) < 0) die("mark guest code");
    } else if (fabric_ram_receive(&ram, STDIN_FILENO) < 0) die("receive initial RAM");
    __builtin___clear_cache(ram.base, (char *)ram.base + bytes);
    checked_count(ram.base, primary ? 0 : CORES * 128);
    run_vcpus(vm, primary, ram_gpa);
    checked_count(ram.base, (primary ? 1 : 2) * CORES * 128);
    if (fabric_ram_send(&ram, STDIN_FILENO, false) < 0) die("transfer ownership");
    size_t sent_pages = ram.last_pages;
    if (primary) {
        if (fabric_ram_receive(&ram, STDIN_FILENO) < 0) die("receive modified RAM");
        checked_count(ram.base, 2 * CORES * 128);
    }
    printf("{\"mode\":\"handoff\",\"role\":\"%s\",\"firstCpu\":%u,\"cores\":%u,\"verifiedCounter\":%u,\"sentPages\":%zu,\"pageBytes\":%zu}\n",
           primary ? "primary" : "peer", primary ? 0 : CORES, CORES, 2 * CORES * 128, sent_pages, ram.page_size);
    if (fabric_ram_close(&ram) < 0) die("release RAM");
}

static void rendezvous(char *base, bool primary, unsigned phase)
{
    unsigned *local = (unsigned *)(base + (primary ? 5 : 6) * COUNTER);
    unsigned *peer = (unsigned *)(base + (primary ? 6 : 5) * COUNTER);
    __atomic_store_n(local, phase, __ATOMIC_RELEASE);
    while (__atomic_load_n(peer, __ATOMIC_ACQUIRE) < phase)
        usleep(100);
}

static void concurrent(struct fabric_kvm *vm, bool primary, size_t bytes)
{
    extern const unsigned char fabric_vcpu_probe_concurrent[];
    struct fabric_coherence *c;
    if (fabric_coherence_open(&c, vm->vm_fd, 0, ram_gpa, RAM_SIZE, RAM_SIZE, STDIN_FILENO, primary))
        die("enable concurrent KVM paging");
    char *base = fabric_coherence_ram(c);
    if (primary) {
        memcpy(base, fabric_vcpu_probe_start, bytes);
        memcpy(base + 2 * COUNTER, fabric_vcpu_probe_start, bytes);
    }
    rendezvous(base, primary, 1);
    size_t text = primary ? 0 : 2 * COUNTER;
    __builtin___clear_cache(base + text, base + text + bytes);
    uintptr_t entry = (uintptr_t)fabric_vcpu_probe_concurrent - (uintptr_t)fabric_vcpu_probe_start;
    run_vcpus(vm, primary, ram_gpa + text + entry);
    rendezvous(base, primary, 2);
    checked_count(base, 2 * CORES * 128);
    uint32_t turns;
    memcpy(&turns, base + COUNTER + sizeof(turns), sizeof(turns));
    if (turns != 32) {
        fprintf(stderr, "page ownership turns %u, expected 32\n", turns);
        exit(EXIT_FAILURE);
    }
    struct fabric_coherence_stats stats;
    if (fabric_coherence_close(c, &stats))
        die("quiesce concurrent KVM paging");
    printf("{\"mode\":\"concurrent\",\"role\":\"%s\",\"firstCpu\":%u,\"cores\":%u,\"verifiedCounter\":%u,\"verifiedAlternatingWrites\":%u,\"pageBytes\":%zu,\"faults\":%llu,\"requests\":%llu,\"pagesSent\":%llu,\"pagesReceived\":%llu,\"readSharing\":%s,\"readGrants\":%llu,\"upgrades\":%llu,\"compression\":%s,\"compressedPages\":%llu,\"payloadSent\":%llu}\n",
           primary ? "primary" : "peer", primary ? 0 : CORES, CORES, 2 * CORES * 128,
           turns, stats.page_size, (unsigned long long)stats.faults, (unsigned long long)stats.requests,
           (unsigned long long)stats.pages_sent, (unsigned long long)stats.pages_received,
           stats.read_sharing ? "true" : "false", (unsigned long long)stats.read_grants,
           (unsigned long long)stats.upgrades, stats.compression ? "true" : "false",
           (unsigned long long)stats.compressed_pages, (unsigned long long)stats.payload_sent);
}

int main(int argc, char **argv)
{
    if ((argc != 2 && argc != 3) || (strcmp(argv[1], "primary") && strcmp(argv[1], "peer")) ||
        (argc == 3 && strcmp(argv[2], "handoff") && strcmp(argv[2], "concurrent"))) {
        fprintf(stderr, "usage: cluster-probe primary|peer [handoff|concurrent] (connected stream on fd 0)\n");
        return 2;
    }
    bool primary = !strcmp(argv[1], "primary");
    signal(SIGPIPE, SIG_IGN);
    alarm(60);
    struct fabric_kvm vm;
    if (fabric_kvm_open(&vm) < 0) die("open KVM");
    size_t bytes = (uintptr_t)fabric_vcpu_probe_end - (uintptr_t)fabric_vcpu_probe_start;
    if (!bytes || bytes > COUNTER) return 1;
    if (argc == 3 && !strcmp(argv[2], "concurrent"))
        concurrent(&vm, primary, bytes);
    else
        handoff(&vm, primary, bytes);
    fabric_kvm_close(&vm);
    return 0;
}
