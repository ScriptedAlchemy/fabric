#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>

int main(void)
{
    enum { count = 4096 };
    const struct rlimit limit = { count + 32, count + 32 };
    if (setrlimit(RLIMIT_NOFILE, &limit)) {
        perror("setrlimit RLIMIT_NOFILE");
        return 1;
    }
    int files[count];
    for (int i = 0; i < count; i++) {
        char path[32];
        snprintf(path, sizeof(path), "/work/files/%d", i);
        files[i] = open(path, O_RDONLY);
        if (files[i] < 0) {
            int error = errno;
            fprintf(stderr, "open %d after holding %d files: errno %d\n", i + 1, i, error);
            errno = error;
            perror(path);
            return 1;
        }
    }
    const int samples[] = { 0, count / 2, count - 1 };
    for (unsigned i = 0; i < sizeof(samples) / sizeof(samples[0]); i++) {
        char actual[16];
        char expected[16];
        int index = samples[i];
        int length = snprintf(expected, sizeof(expected), "%d\n", index);
        ssize_t bytes = read(files[index], actual, sizeof(actual));
        if (bytes != length || memcmp(actual, expected, length)) {
            fprintf(stderr, "read file %d: wanted %d correct bytes, got %zd bytes\n", index, length, bytes);
            return 1;
        }
    }
    for (int i = 0; i < count; i++) {
        if (close(files[i])) {
            perror("close held file");
            return 1;
        }
    }
    puts("Held and closed 4096 export files");
    return 0;
}
