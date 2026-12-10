#define _POSIX_C_SOURCE 200809L
#define _FILE_OFFSET_BITS 64
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

enum { samples = 101, small = 1024, block = 1024 * 1024, blocks = 256 };
static unsigned char expected[block], received[block];

static void require(int ok, const char *message) {
    if (ok) return;
    fprintf(stderr, "%s: %s\n", message, errno ? strerror(errno) : "unexpected data");
    exit(1);
}

static uint64_t now(void) {
    struct timespec time;
    require(clock_gettime(CLOCK_MONOTONIC, &time) == 0, "clock_gettime");
    return (uint64_t)time.tv_sec * 1000000000 + time.tv_nsec;
}

static int compare(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return (x > y) - (x < y);
}

static void report(const char *metric, uint64_t *values, int count) {
    qsort(values, count, sizeof(*values), compare);
    printf("%s %llu %llu %llu %d\n", metric, (unsigned long long)values[count / 2],
           (unsigned long long)values[0], (unsigned long long)values[count - 1], count);
}

static void transfer(int fd, unsigned char *buffer, int length, int reading) {
    while (length > 0) {
        ssize_t n = reading ? read(fd, buffer, length) : write(fd, buffer, length);
        require(n > 0, reading ? "read" : "write");
        buffer += n;
        length -= n;
    }
}

int main(int argc, char **argv) {
    uint64_t times[samples];
    struct stat attr;
    char path[32];
    require(argc == 3 && chdir(argv[1]) == 0, "use export-mount-bench DIR small|all|stat");
    int count = strcmp(argv[2], "stat") == 0 ? 11 : samples;
    memset(expected, 'a', sizeof(expected));

    for (int i = 0; i < count; i++) {
        uint64_t start = now();
        require(stat("input", &attr) == 0, "stat input");
        times[i] = now() - start;
        require(attr.st_size == small && S_ISREG(attr.st_mode), "stat attributes");
    }
    report("statNs", times, count);
    if (count != samples) return 0;

    for (int i = 0; i < count; i++) {
        uint64_t start = now();
        int fd = open("input", O_RDONLY);
        require(fd >= 0, "open input");
        transfer(fd, received, small, 1);
        require(close(fd) == 0, "close input");
        times[i] = now() - start;
        require(memcmp(expected, received, small) == 0, "compare input");
    }
    report("read1KiBNs", times, count);

    for (int i = 0; i < count; i++) {
        snprintf(path, sizeof(path), "small-%d", i);
        uint64_t start = now();
        int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0600);
        require(fd >= 0, "create small");
        transfer(fd, expected, small, 0);
        require(close(fd) == 0, "close small");
        times[i] = now() - start;
    }
    report("write1KiBNs", times, count);
    if (strcmp(argv[2], "all") != 0) return 0;

    unsigned char *bulk = malloc((size_t)blocks * block);
    require(bulk != NULL, "allocate bulk payload");
    for (int i = 0; i < blocks; i++) memset(bulk + (size_t)i * block, i, block);
    uint64_t start = now();
    int fd = open("bulk", O_WRONLY | O_CREAT | O_EXCL, 0600);
    require(fd >= 0, "create bulk");
    for (int i = 0; i < blocks; i++) transfer(fd, bulk + (size_t)i * block, block, 0);
    require(close(fd) == 0, "close bulk output");
    times[0] = now() - start;
    report("write256MiBNs", times, 1);

    memset(bulk, 'a', (size_t)blocks * block);
    start = now();
    fd = open("bulk", O_RDONLY);
    require(fd >= 0, "open bulk");
    for (int i = 0; i < blocks; i++) transfer(fd, bulk + (size_t)i * block, block, 1);
    require(close(fd) == 0, "close bulk input");
    times[0] = now() - start;
    for (int i = 0; i < blocks; i++) {
        memset(expected, i, block);
        require(memcmp(bulk + (size_t)i * block, expected, block) == 0, "compare bulk");
    }
    report("read256MiBNs", times, 1);
    free(bulk);
    return 0;
}
