#ifndef FABRIC_KVM_COHERENCE_H
#define FABRIC_KVM_COHERENCE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

struct fabric_coherence;
struct fabric_coherence_stats {
    uint64_t faults, requests, pages_sent, pages_received, read_grants, upgrades;
    uint64_t compressed_pages, payload_sent;
    bool read_sharing, compression;
    size_t page_size;
};

/* Run in a dedicated VMM worker. The connected stream must be authenticated
 * by the caller, full duplex and dedicated to this slot. Runtime protocol
 * failures exit the worker: closing UFFD in a live VM could expose stale RAM. */
int fabric_coherence_open(struct fabric_coherence **out, int vm_fd, uint32_t slot,
                          uint64_t gpa, size_t bytes, int connected_socket, bool primary);
void *fabric_coherence_ram(struct fabric_coherence *c);
/* Both members call only after all vCPU and userspace access to RAM has stopped. */
int fabric_coherence_close(struct fabric_coherence *c, struct fabric_coherence_stats *stats);

#endif
