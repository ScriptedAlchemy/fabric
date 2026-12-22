#ifndef FABRIC_ARM64_KVM_VCPU_H
#define FABRIC_ARM64_KVM_VCPU_H

#include <linux/kvm.h>
#include <stddef.h>
#include <stdint.h>

struct fabric_kvm {
    int system_fd;
    int vm_fd;
    size_t run_size;
};

struct fabric_vcpu {
    int fd;
    struct kvm_run *run;
    size_t run_size;
    unsigned id;
    struct kvm_vcpu_init init;
};

/* All operations return zero or -1 with errno. Close after a successful open. */
int fabric_kvm_open(struct fabric_kvm *vm);
void fabric_kvm_close(struct fabric_kvm *vm);
int fabric_kvm_map(struct fabric_kvm *vm, unsigned slot, uint64_t ipa, void *ram, size_t size);
int fabric_kvm_forward_psci(struct fabric_kvm *vm);
int fabric_vcpu_open(struct fabric_kvm *vm, struct fabric_vcpu *cpu, unsigned id);
void fabric_vcpu_close(struct fabric_vcpu *cpu);
int fabric_vcpu_poweroff(struct fabric_vcpu *cpu);
int fabric_vcpu_psci_args(struct fabric_vcpu *cpu, uint64_t args[3]);
int fabric_vcpu_mpidr(struct fabric_vcpu *cpu, uint64_t *mpidr);
int fabric_vcpu_boot(struct fabric_vcpu *cpu, uint64_t pc, uint64_t x0);
int fabric_vcpu_get_x(struct fabric_vcpu *cpu, unsigned index, uint64_t *value);
int fabric_vcpu_set_x(struct fabric_vcpu *cpu, unsigned index, uint64_t value);

/* One KVM_RUN; on success the caller consumes cpu->run->exit_reason. */
int fabric_vcpu_run(struct fabric_vcpu *cpu);

#endif
