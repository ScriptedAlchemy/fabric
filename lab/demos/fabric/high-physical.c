// Run as guest root to read the physical frames from pagemap.
#define _GNU_SOURCE
#include <fcntl.h>
#include <inttypes.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <unistd.h>

static void pin(int cpu) {
    cpu_set_t mask;
    CPU_ZERO(&mask);
    CPU_SET(cpu, &mask);
    if (sched_setaffinity(0, sizeof(mask), &mask) || sched_getcpu() != cpu) {
        fprintf(stderr, "could not pin to CPU %d\n", cpu);
        exit(1);
    }
}

static uint64_t physical_page(int pagemap, const volatile void *address, size_t page_size) {
    uint64_t entry;
    off_t position = ((uintptr_t)address / page_size) * sizeof(entry);
    if (pread(pagemap, &entry, sizeof(entry), position) != sizeof(entry)) {
        fputs("could not read guest page frame number\n", stderr);
        exit(1);
    }
    uint64_t physical = (entry & ((UINT64_C(1) << 55) - 1)) * page_size;
    if (!(entry >> 63) || physical < (UINT64_C(1) << 32)) {
        fputs("guest page is absent or below 4 GiB\n", stderr);
        exit(1);
    }
    return physical;
}

int main(void) {
    cpu_set_t allowed;
    if (sched_getaffinity(0, sizeof(allowed), &allowed) || !CPU_ISSET(0, &allowed)) return 1;
    int peer_cpu = CPU_SETSIZE - 1;
    while (peer_cpu > 0 && !CPU_ISSET(peer_cpu, &allowed)) peer_cpu--;
    if (peer_cpu == 0) { fputs("two online CPUs required\n", stderr); return 1; }
    const size_t length = 65536;
    const long page_size = sysconf(_SC_PAGESIZE);
    const uint64_t seed = UINT64_C(0x61ea972cac5e7203);
    if (page_size <= 0 || length % (size_t)page_size) return 1;
    pin(peer_cpu);
    unsigned char *mapping = mmap(NULL, length, PROT_READ | PROT_WRITE,
                                  MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (mapping == MAP_FAILED) { perror("mmap"); return 1; }
    int pagemap = open("/proc/self/pagemap", O_RDONLY);
    if (pagemap == -1) { perror("pagemap"); return 1; }
    uint64_t pages[length / page_size], lowest = UINT64_MAX, highest = 0;
    for (size_t offset = 0; offset < length; offset += page_size) {
        volatile uint64_t *word = (volatile uint64_t *)(mapping + offset);
        *word = seed + offset;
        uint64_t physical = physical_page(pagemap, word, page_size);
        pages[offset / page_size] = physical;
        if (physical < lowest) lowest = physical;
        if (physical > highest) highest = physical;
    }
    pin(0);
    for (size_t offset = 0; offset < length; offset += page_size) {
        volatile uint64_t *word = (volatile uint64_t *)(mapping + offset);
        if (physical_page(pagemap, word, page_size) != pages[offset / page_size] ||
            *word != seed + offset) return 2;
        *word = ~(seed + offset);
    }
    pin(peer_cpu);
    for (size_t offset = 0; offset < length; offset += page_size) {
        volatile uint64_t *word = (volatile uint64_t *)(mapping + offset);
        if (physical_page(pagemap, word, page_size) != pages[offset / page_size] ||
            *word != ~(seed + offset)) return 3;
    }
    close(pagemap);
    printf("physical-min=0x%" PRIx64 " physical-max-page=0x%" PRIx64
           " Linux-pages=%zu page-bytes=%ld writes=%d,0 verifies=0,%d\n",
           lowest, highest, length / page_size, page_size, peer_cpu, peer_cpu);
    return 0;
}
