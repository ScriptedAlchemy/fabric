#define _GNU_SOURCE
#include "coherence.h"
#include "vcpu.h"

#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

enum { CORES = 20, PAGE_STRIDE = 65536 };
extern const char fabric_exec_start[], fabric_exec_end[];
struct slot { struct fabric_vcpu cpu; unsigned expected; int host_cpu; };

static void check(bool ok, const char *what)
{
    if (!ok) {
        fprintf(stderr, "%s failed (errno=%d)\n", what, errno);
        exit(1);
    }
}

static void *run(void *arg)
{
    struct slot *slot = arg;
    cpu_set_t affinity;
    CPU_ZERO(&affinity);
    CPU_SET(slot->host_cpu, &affinity);
    check(!sched_setaffinity(0, sizeof(affinity), &affinity), "pin both calls to the same core");
    check(!fabric_vcpu_run(&slot->cpu), "KVM_RUN");
    struct kvm_run *run = slot->cpu.run;
    check(run->exit_reason == KVM_EXIT_MMIO && run->mmio.is_write && run->mmio.len == 4 &&
          run->mmio.phys_addr == 0x10000000, "report from JIT code");
    uint32_t result;
    memcpy(&result, run->mmio.data, sizeof(result));
    if (result != slot->expected) {
        fprintf(stderr, "vCPU %u called stale guest code, got %u expected %u\n",
                slot->cpu.id, result, slot->expected);
        exit(1);
    }
    return NULL;
}

static void phase(struct slot *slots, unsigned base_value)
{
    pthread_t workers[CORES];
    for (unsigned i = 0; i < CORES; ++i) {
        slots[i].expected = base_value + i;
        check(!pthread_create(&workers[i], NULL, run, slots+i), "start vCPU");
    }
    for (unsigned i = 0; i < CORES; ++i)
        check(!pthread_join(workers[i], NULL), "join vCPU");
}

static void wait_phase(_Atomic unsigned *flag, unsigned phase)
{
    while (atomic_load_explicit(flag, memory_order_acquire) < phase)
        usleep(100);
}

int main(int argc, char **argv)
{
    if (argc != 2 || (strcmp(argv[1], "primary") && strcmp(argv[1], "peer")))
        return 2;
    alarm(40);
    signal(SIGPIPE, SIG_IGN);
    bool primary = !strcmp(argv[1], "primary");
    struct fabric_kvm vm;
    struct fabric_coherence *c;
    check(!fabric_kvm_open(&vm), "open KVM");
    check(!fabric_coherence_open(&c, vm.vm_fd, 0, 0x40200000, 3 * PAGE_STRIDE, 3 * PAGE_STRIDE,
                                 STDIN_FILENO, primary), "open coherent memory");
    char *shared = fabric_coherence_ram(c);
    char *private = mmap(NULL, PAGE_STRIDE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    check(private != MAP_FAILED, "allocate bootstrap");
    size_t len = (uintptr_t)fabric_exec_end - (uintptr_t)fabric_exec_start;
    check(len && len <= 4096, "bootstrap size");
    memcpy(private, fabric_exec_start, len);
    __builtin___clear_cache(private, private + len);
    uint64_t *table = (void *)(private + 4096);
    table[0] = 0x405;       /* Identity device block, attr 1. */
    table[1] = 0x40000701;  /* Identity cacheable RAM block, inner shareable. */
    check(!fabric_kvm_map(&vm, 1, 0x40000000, private, PAGE_STRIDE), "map bootstrap");
    struct slot slots[CORES];
    cpu_set_t available;
    check(!sched_getaffinity(0, sizeof(available), &available) && CPU_COUNT(&available) >= CORES,
          "twenty available CPU cores");
    int host_cpu = 0;
    for (unsigned i = 0; i < CORES; ++i) {
        while (!CPU_ISSET(host_cpu, &available)) ++host_cpu;
        slots[i].host_cpu = host_cpu++;
        unsigned id = i + (primary ? 0 : CORES);
        check(!fabric_vcpu_open(&vm, &slots[i].cpu, id) &&
              !fabric_vcpu_boot(&slots[i].cpu, 0x40000000, id), "open vCPU");
    }
    _Atomic unsigned *a = (void *)(shared + PAGE_STRIDE);
    _Atomic unsigned *b = (void *)(shared + 2 * PAGE_STRIDE);
    if (primary) {
        for (unsigned i = 0; i < CORES; ++i) {
            uint32_t *fn = (void *)(shared + 64 * i);
            fn[0] = 0x52800000 | ((11 + i) << 5); /* mov w0, #(11 + i) */
            fn[1] = 0xd65f03c0; /* ret */
        }
        atomic_store_explicit(a, 1, memory_order_release);
        wait_phase(b, 1);
        phase(slots, 29);
        atomic_store_explicit(a, 2, memory_order_release);
        wait_phase(b, 2);
    } else {
        wait_phase(a, 1);
        phase(slots, 11);
        atomic_store_explicit(b, 1, memory_order_release);
        wait_phase(a, 2);
        phase(slots, 29);
        atomic_store_explicit(b, 2, memory_order_release);
    }
    for (unsigned i = 0; i < CORES; ++i)
        fabric_vcpu_close(&slots[i].cpu);
    struct fabric_coherence_stats stats;
    check(!fabric_coherence_close(c, &stats), "quiesce");
    printf("%s: %u native vCPUs validated replaced executable code, %lu received pages\n",
           argv[1], CORES, (unsigned long)stats.pages_received);
    fabric_kvm_close(&vm);
    munmap(private, PAGE_STRIDE);
    return 0;
}
