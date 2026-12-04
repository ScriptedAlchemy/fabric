#define _GNU_SOURCE
#include "tlbi.h"
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define RAM_GPA UINT64_C(0x40000000)
#define BLOCK (2U << 20)
#define TABLE_DESC (RAM_GPA + 0x2000 + 3)
#define BLOCK_ATTR UINT64_C(0x701) /* Valid 2 MiB block, AF=1, inner shareable. */
extern const char fabric_translation_guest[], fabric_translation_end[];
__asm__(
    ".pushsection .rodata\n.balign 4\n"
    ".global fabric_translation_guest, fabric_translation_end\n"
    "fabric_translation_guest:\n"
    "mov x1, #0xff\n"
    "msr mair_el1, x1\n"
    "mov x1, #0x3519\n" /* 39-bit VA, inner-shareable WBWA, 4 KiB. */
    "movk x1, #0x80, lsl #16\n" /* Disable TTBR1 walks. */
    "msr tcr_el1, x1\n"
    "msr ttbr0_el1, x0\n"
    "dsb ish\n"
    "isb\n"
    "mrs x1, sctlr_el1\n"
    "orr x1, x1, #1\n"
    "orr x1, x1, #4\n"
    "msr sctlr_el1, x1\n"
    "isb\n"
    "mov x2, #0x40200000\n"
    "mov x3, #0x40000000\n"
    "add x3, x3, #0x3, lsl #12\n"
    "ldr w4, [x2]\n"
    "stlr w4, [x3]\n"
    "add x3, x3, #4\n"
    "1: ldar w4, [x3]\n"
    "cbz w4, 1b\n"
    "ldr w4, [x2]\n"
    "add x3, x3, #4\n"
    "stlr w4, [x3]\n"
    "mov w0, #8\nmovk w0, #0x8400, lsl #16\n" /* PSCI_SYSTEM_OFF */
    "hvc #0\n"
    "fabric_translation_end:\n.popsection\n"
);

static void check(int ok, const char *operation)
{
    if (!ok) {
        fprintf(stderr, "%s failed (errno=%d)\n", operation, errno);
        exit(1);
    }
}

struct worker { struct fabric_vcpu *cpu; int core; };

static void pin_to(int core)
{
    cpu_set_t set;
    CPU_ZERO(&set);
    CPU_SET(core, &set);
    check(!sched_setaffinity(0, sizeof(set), &set), "set test CPU affinity");
}

static void *run(void *arg)
{
    struct worker *worker = arg;
    struct fabric_vcpu *cpu = worker->cpu;
    pin_to(worker->core);
    check(fabric_vcpu_run(cpu) == 0 && cpu->run->exit_reason == KVM_EXIT_SYSTEM_EVENT &&
          cpu->run->system_event.type == KVM_SYSTEM_EVENT_SHUTDOWN, "translation guest run");
    return NULL;
}

int main(void)
{
    alarm(10);
    struct fabric_kvm vm;
    struct fabric_vcpu cpu;
    struct fabric_tlbi service;
    uint8_t *ram = mmap(NULL, 3 * BLOCK, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    check(ram != MAP_FAILED, "allocate RAM");
    size_t len = (uintptr_t)fabric_translation_end - (uintptr_t)fabric_translation_guest;
    check(len && len <= 0x1000, "translation guest size");
    memcpy(ram, fabric_translation_guest, len);
    __builtin___clear_cache((char *)ram, (char *)ram + len);
    uint64_t *l1 = (void *)(ram + 0x1000), *l2 = (void *)(ram + 0x2000);
    l1[1] = TABLE_DESC;
    l2[0] = RAM_GPA | BLOCK_ATTR;
    l2[1] = (RAM_GPA + BLOCK) | BLOCK_ATTR;
    *(_Atomic uint32_t *)(ram + BLOCK) = 11;
    *(_Atomic uint32_t *)(ram + 2 * BLOCK) = 29;
    _Atomic uint32_t *mail = (void *)(ram + 0x3000);
    check(!fabric_kvm_open(&vm), "open KVM");
    check(!fabric_kvm_map(&vm, 0, RAM_GPA, ram, 3 * BLOCK), "map RAM");
    check(!fabric_vcpu_open(&vm, &cpu, 0), "open guest vCPU");
    check(!fabric_tlbi_open(&vm, &service, 40), "open maintenance vCPU");
    check(!fabric_vcpu_boot(&cpu, RAM_GPA, RAM_GPA + 0x1000), "boot guest");
    cpu_set_t allowed;
    check(!sched_getaffinity(0, sizeof(allowed), &allowed) && CPU_COUNT(&allowed) >= 2,
          "two physical CPUs");
    int first = 0;
    while (!CPU_ISSET(first, &allowed))
        ++first;
    int second = first + 1;
    while (!CPU_ISSET(second, &allowed))
        ++second;
    pin_to(first);
    struct worker state = { .cpu = &cpu, .core = second };
    pthread_t worker;
    check(!pthread_create(&worker, NULL, run, &state), "start guest");
    while (!atomic_load_explicit(&mail[0], memory_order_acquire))
        sched_yield();
    check(mail[0] == 11, "guest first mapping");
    l2[1] = 0;
    __asm__ volatile("dsb ishst" : : : "memory");
    check(!fabric_tlbi_invalidate(&service), "broadcast from maintenance vCPU");
    check(!fabric_tlbi_invalidate(&service), "repeat maintenance");
    l2[1] = (RAM_GPA + 2 * BLOCK) | BLOCK_ATTR;
    __asm__ volatile("dsb ishst" : : : "memory");
    atomic_store_explicit(&mail[1], 1, memory_order_release);
    check(!pthread_join(worker, NULL), "join guest");
    check(mail[2] == 29, "guest replacement mapping");
    printf("native stage-1 remap: 11 -> 29 with maintenance vCPU 40; two completions PASS\n");
    fabric_tlbi_close(&service);
    fabric_vcpu_close(&cpu);
    fabric_kvm_close(&vm);
    munmap(ram, 3 * BLOCK);
    return 0;
}
