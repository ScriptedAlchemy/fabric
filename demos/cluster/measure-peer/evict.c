#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: %s FILE...\n", argv[0]);
        return 2;
    }
    for (int i = 1; i < argc; i++) {
        int fd = open(argv[i], O_RDONLY);
        if (fd < 0) { perror(argv[i]); return 1; }
        if (fsync(fd) != 0) { perror("fsync"); close(fd); return 1; }
        if (posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED) != 0) { perror("fadvise"); close(fd); return 1; }
        close(fd);
    }
    return 0;
}
