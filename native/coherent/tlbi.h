#ifndef FABRIC_ARM64_TLBI_H
#define FABRIC_ARM64_TLBI_H

#include "vcpu.h"

#define FABRIC_TLBI_CODE_GPA UINT64_C(0x0a000000)
#define FABRIC_TLBI_SLOT 30
#define FABRIC_TLBI_REQUEST_OFFSET 0x10
struct fabric_tlbi {
    struct fabric_kvm *vm;
    struct fabric_vcpu cpu;
    void *code;
    size_t bytes;
};

int fabric_tlbi_open(struct fabric_kvm *vm, struct fabric_tlbi *service, unsigned id);
/* Serialize calls on this vCPU and wait for completion before replying to a peer. */
int fabric_tlbi_invalidate(struct fabric_tlbi *service);
void fabric_tlbi_close(struct fabric_tlbi *service);
#endif
