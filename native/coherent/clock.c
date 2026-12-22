#define _DEFAULT_SOURCE
#include "clock.h"

#include <endian.h>
#include <errno.h>
#include <linux/kvm.h>
#include <stddef.h>
#include <sys/ioctl.h>
#include <sys/socket.h>

#ifndef KVM_ARM_SET_COUNTER_OFFSET
struct kvm_arm_counter_offset { uint64_t counter_offset, reserved; };
#define KVM_ARM_SET_COUNTER_OFFSET _IOW(KVMIO, 0xb5, struct kvm_arm_counter_offset)
#endif

static uint64_t counter(void)
{
    uint64_t ticks;
    __asm__ volatile("isb; mrs %0, cntvct_el0" : "=r"(ticks) : : "memory");
    return ticks;
}

static int packet(int fd, uint64_t *words, size_t count, bool transmit)
{
    if (transmit)
        for (size_t i = 0; i < count; ++i)
            words[i] = htobe64(words[i]);
    char *p = (char *)words;
    size_t remaining = sizeof(*words) * count;
    while (remaining) {
        ssize_t n = transmit ? send(fd, p, remaining, MSG_NOSIGNAL) : recv(fd, p, remaining, 0);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0) {
            if (!n)
                errno = ECONNRESET;
            return -1;
        }
        remaining -= n;
        p += n;
    }
    if (!transmit)
        for (size_t i = 0; i < count; ++i)
            words[i] = be64toh(words[i]);
    return 0;
}

int fabric_clock_sync(int vm_fd, int stream_fd, bool primary, struct fabric_clock_sample *out)
{
    uint64_t frequency;
    __asm__ volatile("mrs %0, cntfrq_el0" : "=r"(frequency));
    const uint64_t protocol = UINT64_C(0x464142434c4b0001);
    uint64_t hello[] = { protocol, frequency, primary };
    if (packet(stream_fd, hello, 3, true) || packet(stream_fd, hello, 3, false))
        return -1;
    if (hello[0] != protocol || !frequency || hello[1] != frequency || hello[2] != !primary) {
        errno = EPROTO;
        return -1;
    }
    uint64_t offset = 0, min_delay = UINT64_MAX;
    for (unsigned i = 0; i < 16; ++i) {
        uint64_t nonce = i, stamps[2];
        if (!primary) {
            if (packet(stream_fd, &nonce, 1, false))
                return -1;
            stamps[0] = counter();
            if (nonce != i) {
                errno = EPROTO;
                return -1;
            }
            stamps[1] = counter();
            if (packet(stream_fd, stamps, 2, true))
                return -1;
            continue;
        }
        uint64_t start = counter();
        if (packet(stream_fd, &nonce, 1, true) || packet(stream_fd, stamps, 2, false))
            return -1;
        uint64_t stop = counter();
        uint64_t residence = stamps[1] - stamps[0];
        if (stop - start < residence)
            continue;
        uint64_t delay = (stop - start) - residence;
        if (delay < min_delay) {
            min_delay = delay;
            offset = (stamps[0] - start) - delay / 2;
        }
    }
    uint64_t estimate[] = { offset, min_delay };
    if (packet(stream_fd, estimate, 2, primary))
        return -1;
    if (!primary) {
        offset = estimate[0];
        min_delay = estimate[1];
    }
    if (min_delay == UINT64_MAX) {
        errno = ERANGE;
        return -1;
    }
    struct kvm_arm_counter_offset setting = { .counter_offset = primary ? 0 : offset };
    uint64_t status = ioctl(vm_fd, KVM_ARM_SET_COUNTER_OFFSET, &setting) < 0 ? errno : 0;
    uint64_t peer_status = status;
    if (packet(stream_fd, &peer_status, 1, true) || packet(stream_fd, &peer_status, 1, false))
        return -1;
    if (status || peer_status) {
        errno = status ? (int)status : EREMOTEIO;
        return -1;
    }
    *out = (struct fabric_clock_sample){ frequency, min_delay / 2 + 1 };
    return 0;
}
