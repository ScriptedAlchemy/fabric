// spawn-caller N PATH posix|clone|literal: start PATH N times with FABRIC_SPAN=remote in the child's
// environment, from a path buffer the caller keeps, while a second thread keeps reading that buffer.
// posix uses posix_spawn, clone uses clone(CLONE_VM|CLONE_VFORK) and literal passes a string literal,
// which lives in read-only memory. It reports spawns whose child failed, spawns after which the buffer
// no longer held the path, and reads by the second thread that saw other bytes.
#define _GNU_SOURCE
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static char path[256], expected[256];
static const char literal[] = "/bin/true";
static size_t length;
static volatile int stop;
static volatile long torn, reads;

static void *reader(void *unused) {
  (void)unused;
  while (!stop) {
    if (memcmp(path, expected, length + 1)) torn++;
    reads++;
  }
  return NULL;
}

static int child(void *unused) {
  char *argv[] = {path, NULL};
  (void)unused;
  execve(path, argv, environ);
  _exit(127);
}

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "usage: spawn-caller N PATH posix|clone|literal\n");
    return 2;
  }
  int n = atoi(argv[1]);
  const char *mode = argv[3];
  if (strlen(argv[2]) >= sizeof path) return 2;
  strcpy(path, argv[2]);
  strcpy(expected, argv[2]);
  length = strlen(path);
  setenv("FABRIC_SPAN", "remote", 1);
  pthread_t thread;
  pthread_create(&thread, NULL, reader, NULL);
  char *stack = malloc(1 << 16);
  long failed = 0, changed = 0;
  for (int i = 0; i < n; i++) {
    pid_t pid = -1;
    if (!strcmp(mode, "clone")) {
      pid = clone(child, stack + (1 << 16), CLONE_VM | CLONE_VFORK | SIGCHLD, NULL);
    } else {
      char *file = strcmp(mode, "literal") ? path : (char *)literal;
      char *args[] = {file, NULL};
      if (posix_spawn(&pid, file, NULL, NULL, args, environ)) pid = -1;
    }
    if (pid < 0) {
      failed++;
      continue;
    }
    if (memcmp(path, expected, length + 1)) changed++;
    for (size_t k = 0; k < sizeof literal; k++)
      if (((const volatile char *)literal)[k] != "/bin/true"[k]) { changed++; break; }
    int status;
    waitpid(pid, &status, 0);
    if (!WIFEXITED(status) || WEXITSTATUS(status)) failed++;
  }
  stop = 1;
  pthread_join(thread, NULL);
  printf("spawn-caller mode=%s spawns=%d failed=%ld changed-after-spawn=%ld torn-reads=%ld reads=%ld\n",
         mode, n, failed, changed, torn, reads);
  return failed || changed ? 1 : 0;
}
