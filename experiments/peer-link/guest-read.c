#define _GNU_SOURCE
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

static uint64_t clock_ns(void)
{
    struct timespec time;
    if (clock_gettime(CLOCK_MONOTONIC, &time)) return 0;
    return (uint64_t)time.tv_sec * 1000000000 + time.tv_nsec;
}

int main(void)
{
    int fd = open("/work/source", O_RDONLY | O_DIRECT);
    if (fd < 0) {
        perror("open");
        return 1;
    }
    _Alignas(4096) uint8_t bytes[4096];
    uint64_t start = clock_ns();
    ssize_t length = pread(fd, bytes, sizeof(bytes), 0);
    uint64_t end = clock_ns();
    close(fd);
    if (length != sizeof(bytes) || !start || end < start) {
        fprintf(stderr, "read returned %zd bytes\n", length);
        return 1;
    }
    for (unsigned i = 0; i < sizeof(bytes); i++) {
        if (bytes[i] != 0x53) return 1;
    }
    printf("%zd %" PRIu64 "\n", length, end - start);
}
