#define _GNU_SOURCE
#include "vcpu.h"

#include <errno.h>
#include <inttypes.h>
#include <linux/psci.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

extern const char smccc_program[], smccc_restart[], smccc_program_end[];
__asm__ (
    ".pushsection .rodata\n"
    ".balign 4\n"
    ".global smccc_program, smccc_restart, smccc_program_end\n"
    "smccc_program:\n"
    "mov w0, #3\n"
    "movk w0, #0xc400, lsl #16\n"
    "mov x1, #0x101\n"
    "mov x2, #0x40000000\n"
    "mov x3, #0x35\n"
    "hvc #0\n"
    "mov x6, #0x10000000\n"
    "str x0, [x6]\n"
    "mov w0, #4\n"
    "movk w0, #0x8400, lsl #16\n"
    "mov x1, #0x101\n"
    "movk x1, #0xbeef, lsl #48\n"
    "mov x2, #0\n"
    "hvc #0\n"
    "str x0, [x6]\n"
    "mov x9, #0x45\n"
    "mov w0, #2\n"
    "movk w0, #0x8400, lsl #16\n"
    "hvc #0\n"
    "brk #0\n"
    "smccc_restart:\n"
    "mov x6, #0x10000000\n"
    "str x9, [x6]\n"
    "str x0, [x6]\n"
    "mov w0, #10\n"
    "movk w0, #0x8400, lsl #16\n"
    "mov w1, #2\n"
    "movk w1, #0x8400, lsl #16\n"
    "hvc #0\n"
    "str x0, [x6]\n"
    "mov w0, #10\n"
    "movk w0, #0x8400, lsl #16\n"
    "mov w1, #14\n"
    "movk w1, #0xc400, lsl #16\n"
    "hvc #0\n"
    "str x0, [x6]\n"
    "smccc_program_end:\n"
    ".popsection\n"
);

static void check(int condition, const char *operation)
{
    if (!condition) {
        fprintf(stderr, "%s failed (errno=%d)\n", operation, errno);
        exit(EXIT_FAILURE);
    }
}

static void check_guest_report(struct fabric_vcpu *cpu, uint64_t expected)
{
    uint64_t report;
    check(fabric_vcpu_run(cpu) == 0, "run for MMIO reply");
    check(cpu->run->exit_reason == KVM_EXIT_MMIO && cpu->run->mmio.is_write &&
          cpu->run->mmio.phys_addr == 0x10000000 && cpu->run->mmio.len == sizeof(report),
          "guest MMIO reply");
    memcpy(&report, cpu->run->mmio.data, sizeof(report));
    check(report == expected, "guest returned expected value");
}

int main(void)
{
    alarm(10);
    struct fabric_kvm vm;
    struct fabric_vcpu cpu;
    long page_size = sysconf(_SC_PAGESIZE);
    check(page_size > 0, "page size");
    void *ram = mmap(NULL, page_size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    check(ram != MAP_FAILED, "allocate RAM");
    size_t len = (uintptr_t)smccc_program_end - (uintptr_t)smccc_program;
    check(len > 0 && len < (size_t)page_size, "SMCCC probe size");
    memcpy(ram, smccc_program, len);
    __builtin___clear_cache(ram, (char *)ram + len);
    check(fabric_kvm_open(&vm) == 0, "open KVM");
    check(fabric_kvm_map(&vm, 0, 0x40000000, ram, page_size) == 0, "set RAM");
    check(fabric_kvm_forward_psci(&vm) == 0, "forward PSCI");
    check(fabric_vcpu_open(&vm, &cpu, 16) == 0, "create vCPU 16");
    uint64_t mpidr;
    check(fabric_vcpu_mpidr(&cpu, &mpidr) == 0, "read MPIDR");
    check((mpidr & UINT64_C(0xff00ffffff)) == 0x100, "MPIDR affinity");
    check(fabric_vcpu_boot(&cpu, 0x40000000, 0) == 0, "boot vCPU 16");
    const uint32_t fn[] = { 0xc4000003U, 0x84000004U };
    for (unsigned i = 0; i < 2; ++i) {
        uint64_t args[3];
        check(fabric_vcpu_run(&cpu) == 0, "run HVC");
        fprintf(stderr, "exit_reason=%u function=0x%" PRIx64 "\n", cpu.run->exit_reason,
                (uint64_t)cpu.run->hypercall.nr);
        check(cpu.run->exit_reason == KVM_EXIT_HYPERCALL && cpu.run->hypercall.nr == fn[i],
              "unexpected HVC exit");
        check(!fabric_vcpu_psci_args(&cpu,args), "get PSCI arguments");
        check(args[0] == 0x101, "remote affinity and SMC32 narrowing");
        check(args[1] == (i ? 0 : 0x40000000), "entry or affinity level");
        if (!i)
            check(args[2] == 0x35, "CPU_ON context");
        const uint64_t reply = UINT64_C(0x4321123456789abc) + i;
        check(fabric_vcpu_set_x(&cpu, 0, reply) == 0, "set PSCI reply");
        check_guest_report(&cpu, reply);
    }
    check(!fabric_vcpu_run(&cpu) && cpu.run->exit_reason == KVM_EXIT_HYPERCALL &&
          cpu.run->hypercall.nr == PSCI_0_2_FN_CPU_OFF, "forward CPU_OFF");
    check(!fabric_vcpu_poweroff(&cpu), "park CPU");
    struct kvm_mp_state state;
    check(!ioctl(cpu.fd,KVM_GET_MP_STATE,&state) && state.mp_state == KVM_MP_STATE_STOPPED,
          "parked KVM state");
    uint64_t pc = UINT64_C(0x40000000) + (uintptr_t)smccc_restart - (uintptr_t)smccc_program;
    check(!fabric_vcpu_boot(&cpu, pc, 0x75), "restart CPU with new context");
    check_guest_report(&cpu, 0);     /* x9 from the previous boot was cleared. */
    check_guest_report(&cpu, 0x75);  /* PSCI CPU_ON context. */
    check_guest_report(&cpu, PSCI_RET_SUCCESS); /* PSCI_FEATURES(CPU_OFF) */
    check_guest_report(&cpu, PSCI_RET_NOT_SUPPORTED); /* PSCI_FEATURES(SYSTEM_SUSPEND) */
    printf("vCPU 16 MPIDR=0x%" PRIx64 ": PSCI CPU_ON64/AFFINITY_INFO32, OFF/restart, feature discovery PASS\n", mpidr);
    fabric_vcpu_close(&cpu);
    fabric_kvm_close(&vm);
    munmap(ram, page_size);
    return 0;
}
