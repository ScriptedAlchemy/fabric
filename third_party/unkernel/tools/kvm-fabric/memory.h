#ifndef FABRIC_KVM_MEMORY_H
#define FABRIC_KVM_MEMORY_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

struct fabric_ram {
    void *base;
    size_t bytes, page_size, last_pages;
    bool active, failed;
    uint64_t gpa, generation;
    uint32_t slot;
    int vm_fd;
    unsigned char *host_dirty, *dirty;
};

int fabric_ram_open(struct fabric_ram *ram, int vm_fd, uint32_t slot, uint64_t gpa,
                    size_t bytes, bool initially_active);
/* KVM logs vCPU stores. Mark every userspace/device write before the next handoff. */
int fabric_ram_mark(struct fabric_ram *ram, size_t offset, size_t length);
/* Stop all local vCPUs and other writers before either call. Use one trusted,
 * ordered session. A failed handoff fences both parties on connection teardown.
 * Only an active member may execute. vCPU/device state has its own handoff. */
int fabric_ram_send(struct fabric_ram *ram, int fd, bool full);
int fabric_ram_receive(struct fabric_ram *ram, int fd);
int fabric_ram_close(struct fabric_ram *ram);

#endif
