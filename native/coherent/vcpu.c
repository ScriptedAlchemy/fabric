#include "vcpu.h"

#include <errno.h>
#include <fcntl.h>
#include <linux/psci.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

#define CORE_REG(field) (KVM_REG_ARM64 | KVM_REG_SIZE_U64 | KVM_REG_ARM_CORE | KVM_REG_ARM_CORE_REG(field))

/* Linux 6.4 UAPI. Older build headers can still target a host supporting this ioctl. */
#ifndef KVM_ARM_VM_SMCCC_CTRL
#define KVM_ARM_VM_SMCCC_CTRL 0
#define KVM_ARM_VM_SMCCC_FILTER 0
#define KVM_SMCCC_FILTER_FWD_TO_USER 2
struct kvm_smccc_filter {
    uint32_t base;
    uint32_t nr_functions;
    uint8_t action;
    uint8_t pad[15];
};
#endif

static int failed(int error)
{
    errno = error;
    return -1;
}

void fabric_kvm_close(struct fabric_kvm *vm)
{
    if (vm->vm_fd >= 0)
        close(vm->vm_fd);
    if (vm->system_fd >= 0)
        close(vm->system_fd);
    *vm = (struct fabric_kvm){ .system_fd = -1, .vm_fd = -1 };
}

int fabric_kvm_open(struct fabric_kvm *vm)
{
    *vm = (struct fabric_kvm){ .system_fd = -1, .vm_fd = -1 };
    vm->system_fd = open("/dev/kvm", O_RDWR | O_CLOEXEC);
    if (vm->system_fd < 0)
        return -1;
    int version = ioctl(vm->system_fd, KVM_GET_API_VERSION, 0);
    int error = EPROTONOSUPPORT;
    if (version < 0)
        goto ioctl_error;
    if (version != KVM_API_VERSION)
        goto fail;
    int size = ioctl(vm->system_fd, KVM_GET_VCPU_MMAP_SIZE, 0);
    if (size < 0)
        goto ioctl_error;
    if ((size_t)size < sizeof(struct kvm_run))
        goto fail;
    vm->run_size = (size_t)size;
    vm->vm_fd = ioctl(vm->system_fd, KVM_CREATE_VM, 0);
    if (vm->vm_fd >= 0)
        return 0;
ioctl_error:
    error = errno;
fail:
    fabric_kvm_close(vm);
    return failed(error);
}

int fabric_kvm_map(struct fabric_kvm *vm, unsigned slot, uint64_t ipa, void *ram, size_t size)
{
    struct kvm_userspace_memory_region region = {
        .slot = slot,
        .guest_phys_addr = ipa,
        .memory_size = size,
        .userspace_addr = (uintptr_t)ram,
    };
    return ioctl(vm->vm_fd, KVM_SET_USER_MEMORY_REGION, &region);
}

int fabric_kvm_forward_psci(struct fabric_kvm *vm)
{
    struct kvm_smccc_filter filters[] = {
        {.base = PSCI_0_2_FN_CPU_OFF, .nr_functions = 3, .action = KVM_SMCCC_FILTER_FWD_TO_USER},
        {.base = PSCI_0_2_FN64_CPU_ON, .nr_functions = 2, .action = KVM_SMCCC_FILTER_FWD_TO_USER},
    };
    for (unsigned i = 0; i < sizeof(filters)/sizeof(filters[0]); ++i) {
        struct kvm_device_attr attr = {
            .group = KVM_ARM_VM_SMCCC_CTRL, .attr = KVM_ARM_VM_SMCCC_FILTER,
            .addr = (uintptr_t)&filters[i],
        };
        if (ioctl(vm->vm_fd, KVM_SET_DEVICE_ATTR, &attr) < 0)
            return -1;
    }
    return 0;
}

void fabric_vcpu_close(struct fabric_vcpu *cpu)
{
    if (cpu->run)
        munmap(cpu->run, cpu->run_size);
    if (cpu->fd >= 0)
        close(cpu->fd);
    *cpu = (struct fabric_vcpu){ .fd = -1 };
}

int fabric_vcpu_open(struct fabric_kvm *vm, struct fabric_vcpu *cpu, unsigned id)
{
    *cpu = (struct fabric_vcpu){ .fd = -1, .id = id, .run_size = vm->run_size };
    if (ioctl(vm->vm_fd, KVM_ARM_PREFERRED_TARGET, &cpu->init) < 0)
        return -1;
    cpu->init.features[0] |= 1U << KVM_ARM_VCPU_PSCI_0_2;
    if (id != 0)
        cpu->init.features[0] |= 1U << KVM_ARM_VCPU_POWER_OFF;
    cpu->fd = ioctl(vm->vm_fd, KVM_CREATE_VCPU, (unsigned long)id);
    if (cpu->fd < 0)
        return -1;
    if (ioctl(cpu->fd, KVM_ARM_VCPU_INIT, &cpu->init) == 0) {
        void *run = mmap(NULL, vm->run_size, PROT_READ | PROT_WRITE, MAP_SHARED, cpu->fd, 0);
        if (run != MAP_FAILED) {
            cpu->run = run;
            return 0;
        }
    }
    int error = errno;
    fabric_vcpu_close(cpu);
    return failed(error);
}

int fabric_vcpu_poweroff(struct fabric_vcpu *cpu)
{
    /* Re-INIT resets EL1 translation, timer, general and FP registers before the next CPU_ON. */
    if (ioctl(cpu->fd, KVM_ARM_VCPU_INIT, &cpu->init) < 0)
        return -1;
    struct kvm_mp_state state = {.mp_state = KVM_MP_STATE_STOPPED};
    return ioctl(cpu->fd, KVM_SET_MP_STATE, &state);
}

int fabric_vcpu_psci_args(struct fabric_vcpu *cpu, uint64_t args[3])
{
    for (unsigned i = 0; i < 3; ++i) {
        if (fabric_vcpu_get_x(cpu, i + 1, &args[i]) < 0)
            return -1;
        if (!(cpu->run->hypercall.nr & PSCI_0_2_64BIT))
            args[i] = (uint32_t)args[i];
    }
    return 0;
}

static int reg_io(struct fabric_vcpu *cpu, unsigned long request, uint64_t id, uint64_t *value)
{
    struct kvm_one_reg reg = {.id = id, .addr = (uintptr_t)value};
    return ioctl(cpu->fd, request, &reg);
}

int fabric_vcpu_mpidr(struct fabric_vcpu *cpu, uint64_t *mpidr)
{
    return reg_io(cpu, KVM_GET_ONE_REG, ARM64_SYS_REG(3, 0, 0, 0, 5), mpidr);
}

int fabric_vcpu_get_x(struct fabric_vcpu *cpu, unsigned index, uint64_t *value)
{
    if (index >= 31)
        return failed(EINVAL);
    return reg_io(cpu, KVM_GET_ONE_REG, CORE_REG(regs.regs[0]) + 2U*index, value);
}

int fabric_vcpu_set_x(struct fabric_vcpu *cpu, unsigned index, uint64_t value)
{
    if (index >= 31)
        return failed(EINVAL);
    return reg_io(cpu, KVM_SET_ONE_REG, CORE_REG(regs.regs[0]) + 2U*index, &value);
}

int fabric_vcpu_boot(struct fabric_vcpu *cpu, uint64_t pc, uint64_t x0)
{
    struct kvm_mp_state state = {.mp_state = KVM_MP_STATE_RUNNABLE};
    /* Fresh KVM ARM64 vCPUs reset at EL1h with DAIF masked and the MMU off. */
    if (reg_io(cpu, KVM_SET_ONE_REG, CORE_REG(regs.pc), &pc) < 0 ||
        fabric_vcpu_set_x(cpu, 0, x0) < 0)
        return -1;
    return ioctl(cpu->fd, KVM_SET_MP_STATE, &state);
}

int fabric_vcpu_run(struct fabric_vcpu *cpu)
{
    return ioctl(cpu->fd, KVM_RUN, 0);
}
