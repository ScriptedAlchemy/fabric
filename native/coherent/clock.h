#ifndef FABRIC_KVM_CLOCK_H
#define FABRIC_KVM_CLOCK_H

#include <stdbool.h>
#include <stdint.h>

struct fabric_clock_sample {
    uint64_t frequency_hz;
    uint64_t uncertainty_ticks;
};

/* Owns the stream during calibration. Call before starting either member's vCPUs. */
int fabric_clock_sync(int vm_fd, int stream_fd, bool primary, struct fabric_clock_sample *out);
#endif
