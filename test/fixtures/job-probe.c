/* What a standing job tries against its guest. `threads N SECONDS` starts up to N threads, says how many started and
 * keeps them. `flags FILE` changes a file's flags, which the launcher's filter refuses. `hold MIB SECONDS` writes to
 * MIB MiB of memory, says so and keeps it. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/fs.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

static void *wait_forever(void *unused) {
  for (;;) pause();
  return unused;
}

int main(int argc, char **argv) {
  if (argc == 4 && !strcmp(argv[1], "threads")) {
    pthread_attr_t small;
    pthread_attr_init(&small);
    pthread_attr_setstacksize(&small, PTHREAD_STACK_MIN);
    int started = 0;
    for (pthread_t thread; started < atoi(argv[2]) && !pthread_create(&thread, &small, wait_forever, NULL);) started++;
    printf("%d threads\n", started);
    fflush(stdout);
    sleep(atoi(argv[3]));
    return 0;
  }
  if (argc == 4 && !strcmp(argv[1], "hold")) {
    size_t bytes = (size_t)atoi(argv[2]) << 20;
    char *held = malloc(bytes);
    if (!held) return perror("malloc"), 1;
    memset(held, 1, bytes);
    printf("held %s\n", argv[2]);
    fflush(stdout);
    sleep(atoi(argv[3]));
    return held[bytes - 1] == 1 ? 0 : 1;
  }
  if (argc == 3 && !strcmp(argv[1], "flags")) {
    int file = open(argv[2], O_RDONLY | O_CREAT, 0644), flags = FS_NODUMP_FL;
    if (file < 0) return perror("open"), 1;
    puts(ioctl(file, FS_IOC_SETFLAGS, &flags) ? strerror(errno) : "changed");
    return 0;
  }
  return 2;
}
