#define _DEFAULT_SOURCE
#include "tlbi.h"

#include <errno.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

#define ACK_GPA (FABRIC_TLBI_CODE_GPA + UINT64_C(0x10000))
extern const char fabric_tlbi_program[], fabric_tlbi_end[];
__asm__ (
    ".pushsection .rodata\n"
    ".balign 4\n"
    ".global fabric_tlbi_program, fabric_tlbi_end\n"
    "fabric_tlbi_program:\n"
    "dsb ish\n"
    "tlbi vmalle1is\n"
    "dsb ish\n"
    "isb\n"
    "str wzr, [x0]\n"
    "b fabric_tlbi_program\n"
    "fabric_tlbi_end:\n"
    ".popsection\n"
);

void fabric_tlbi_close(struct fabric_tlbi *service)
{
    fabric_vcpu_close(&service->cpu);
    if (service->code) {
        fabric_kvm_map(service->vm, FABRIC_TLBI_SLOT, FABRIC_TLBI_CODE_GPA, NULL, 0);
        munmap(service->code, service->bytes);
    }
    service->code = NULL;
}

int fabric_tlbi_open(struct fabric_kvm *vm, struct fabric_tlbi *service, unsigned id)
{
    *service = (struct fabric_tlbi){ .vm = vm, .cpu.fd = -1 };
    long page = sysconf(_SC_PAGESIZE);
    size_t len = (uintptr_t)fabric_tlbi_end - (uintptr_t)fabric_tlbi_program;
    if (!len || page <= 0 || len > (size_t)page || page > 65536) {
        errno = EINVAL;
        return -1;
    }
    void *code = mmap(NULL, page, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (code == MAP_FAILED)
        return -1;
    memcpy(code, fabric_tlbi_program, len);
    __builtin___clear_cache(code, (char *)code + len);
    struct kvm_userspace_memory_region slot = {
        .slot = FABRIC_TLBI_SLOT, .flags = KVM_MEM_READONLY,
        .guest_phys_addr = FABRIC_TLBI_CODE_GPA, .memory_size = page, .userspace_addr = (uintptr_t)code,
    };
    if (ioctl(vm->vm_fd, KVM_SET_USER_MEMORY_REGION, &slot) < 0) {
        int error = errno;
        munmap(code, page);
        errno = error;
        return -1;
    }
    service->code = code;
    service->bytes = page;
    if (!fabric_vcpu_open(vm, &service->cpu, id) &&
        !fabric_vcpu_boot(&service->cpu, FABRIC_TLBI_CODE_GPA, ACK_GPA))
        return 0;
    int error = errno;
    fabric_tlbi_close(service);
    errno = error;
    return -1;
}

int fabric_tlbi_invalidate(struct fabric_tlbi *service)
{
    struct fabric_vcpu *cpu = &service->cpu;
    int status;
    do {
        status = fabric_vcpu_run(cpu);
    } while (status < 0 && errno == EINTR);
    if (status < 0)
        return -1;
    if (cpu->run->exit_reason != KVM_EXIT_MMIO || !cpu->run->mmio.is_write ||
        cpu->run->mmio.phys_addr != ACK_GPA || cpu->run->mmio.len != 4) {
        errno = EPROTO;
        return -1;
    }
    return 0;
}
