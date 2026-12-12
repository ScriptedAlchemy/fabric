#include <errno.h>
#include <stdlib.h>
#include <unistd.h>

ssize_t __real_read(int fd, void *buf, size_t count);
ssize_t __real_write(int fd, const void *buf, size_t count);

/* This build-only seam bounds read syscalls and makes a partial write deterministic. */
ssize_t __wrap_read(int fd, void *buf, size_t count) {
    static unsigned reads;
    if (getenv("SPAN_SHIM_COUNT_READS") && ++reads > 100) _exit(220);
    return __real_read(fd, buf, count);
}

ssize_t __wrap_write(int fd, const void *buf, size_t count) {
    static int partial;
    const char *gate = getenv("SPAN_SHIM_WRITE_GATE");
    if (fd == STDOUT_FILENO && gate) {
        char permit;
        if (__real_read(atoi(gate), &permit, 1) != 1) _exit(221);
        if (!partial++ && count > 7) count = 7;
    }
    if (fd == STDOUT_FILENO && getenv("SPAN_SHIM_PARTIAL_WRITE")) {
        if (partial++) {
            errno = EPIPE;
            return -1;
        }
        if (count > 7) count = 7;
    }
    return __real_write(fd, buf, count);
}
