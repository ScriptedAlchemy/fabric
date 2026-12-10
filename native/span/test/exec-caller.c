// exec-caller MODE ...: callers for the exec paths the span supervisor must leave intact. Each prints one result line.
// They come from the R1 review of native/span.
//   badflag       execveat(AT_FDCWD, buf, ..., 0x1): EINVAL before the kernel opens the file
//   execcheck     execveat(AT_FDCWD, buf, ..., AT_EXECVE_CHECK)
//   nproc         RLIMIT_NPROC=0, setuid(65534), execve(buf): runs, since the new user owns no process yet
//   eagain        a child already runs as 65534; RLIMIT_NPROC=0, setuid(65534), execve(buf): EAGAIN before the open
//   e2big         execve(buf) with 3 MiB of argv: E2BIG after the open
//   asuser PATH ARG...   RLIMIT_NOFILE 77, umask 077, no groups, setgid/setuid 65534, then exec PATH
//   nonblock PATH ARG... set O_NONBLOCK on fd 0, then exec PATH
//   bare NAME     execve(NAME) with no slash, as the kernel resolves it against the cwd
//   e2big2        execve(buf) with 31 arguments of 100 KiB: E2BIG after the open
//   reuse         a CLONE_VM|CLONE_VFORK child's exec fails before the open; then fork until its pid comes back
//   listener      install a seccomp filter with a new listener
// Every mode puts FABRIC_SPAN=remote first in the environment it passes on.
#define _GNU_SOURCE
#include <errno.h>
#include <grp.h>
#include <sched.h>
#include <signal.h>
#include <sys/wait.h>
#include <sys/prctl.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

extern char **environ;
#ifndef AT_EXECVE_CHECK
#define AT_EXECVE_CHECK 0x10000
#endif

static char **remote_env(void) {
  int n = 0;
  while (environ[n]) n++;
  char **env = calloc(n + 2, sizeof *env);
  static char pref[64];
  snprintf(pref, sizeof pref, "FABRIC_SPAN=%s", getenv("M") ? getenv("M") : "remote");
  env[0] = pref;
  memcpy(env + 1, environ, n * sizeof *env);
  return env;
}

static char buf[64] = "/bin/true";

static void report(const char *mode, long rc, int err) {
  printf("%s rc=%ld errno=%d(%s) buf-after=\"%s\"\n", mode, rc, err, err ? strerror(err) : "-", buf);
  fflush(stdout);
}

static int reuse_child(void *unused) {
  (void)unused;
  char *args[] = {buf, NULL};
  syscall(SYS_execveat, AT_FDCWD, buf, args, remote_env(), 0x1);
  _exit(0);
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  if (!strcmp(argv[1], "reuse")) {
    // A CLONE_VM|CLONE_VFORK child's exec fails before the open. Then the parent reuses its buffer and
    // forks until a child gets the dead child's pid; that child execs /bin/true locally.
    char *stack = malloc(1 << 16);
    pid_t c = clone(reuse_child, stack + (1 << 16), CLONE_VM | CLONE_VFORK | SIGCHLD, NULL);
    waitpid(c, NULL, 0);
    printf("reuse child=%d buf-after-failed-exec=\"%s\"\n", c, buf);
    strcpy(buf, "CLOBBERME-parent-data");
    printf("reuse parent wrote \"%s\"\n", buf);
    fflush(stdout);
    for (int i = 0; i < 200000; i++) {
      pid_t p = fork();
      if (p == 0) {
        if (getpid() == c) {
          char *targs[] = {"/bin/true", NULL};
          char *lenv[] = {"FABRIC_SPAN=local", NULL};
          execve("/bin/true", targs, lenv);
        }
        _exit(0);
      }
      waitpid(p, NULL, 0);
      if (p == c) {
        usleep(200000);
        printf("reuse pid %d came back after %d forks; parent buf now \"%s\"\n", c, i + 1, buf);
        return 0;
      }
    }
    printf("reuse pid %d never came back\n", c);
    return 0;
  }
  if (!strcmp(argv[1], "listener")) {
    struct { unsigned short code; unsigned char jt, jf; unsigned int k; } allow = {0x06, 0, 0, 0x7fff0000};
    struct { unsigned short len; void *filter; } prog = {1, &allow};
    prctl(38 /* PR_SET_NO_NEW_PRIVS */, 1, 0, 0, 0);
    long rc = syscall(SYS_seccomp, 1 /* SET_MODE_FILTER */, 1 << 3 /* NEW_LISTENER */, &prog);
    printf("listener rc=%ld errno=%d(%s)\n", rc, rc < 0 ? errno : 0, rc < 0 ? strerror(errno) : "-");
    return 0;
  }
  if (!strcmp(argv[1], "e2big2")) {
    char *bigargs[40] = {buf};
    for (int i = 1; i < 31; i++) {
      bigargs[i] = malloc(100 << 10);
      memset(bigargs[i], 'x', (100 << 10) - 1);
      bigargs[i][(100 << 10) - 1] = 0;
    }
    long rc = execve(buf, bigargs, remote_env());
    report("e2big2", rc, errno);
    return 0;
  }
  const char *mode = argv[1];
  char *args[] = {buf, NULL};
  if (!strcmp(mode, "badflag") || !strcmp(mode, "execcheck")) {
    long rc = syscall(SYS_execveat, AT_FDCWD, buf, args, remote_env(), !strcmp(mode, "badflag") ? 0x1 : AT_EXECVE_CHECK);
    report(mode, rc, rc < 0 ? errno : 0);
    return 0;
  }
  if (!strcmp(mode, "nproc")) {
    struct rlimit zero = {0, 0};
    setrlimit(RLIMIT_NPROC, &zero);
    if (setgid(65534) || setuid(65534)) perror("setuid");
    long rc = execve(buf, args, remote_env());
    report(mode, rc, errno);
    return 0;
  }
  if (!strcmp(mode, "eagain")) {
    pid_t holder = fork();
    if (holder == 0) {
      if (setgid(65534) || setuid(65534)) _exit(1);
      pause();
      _exit(0);
    }
    usleep(100000);
    struct rlimit zero = {0, 0};
    setrlimit(RLIMIT_NPROC, &zero);
    if (setgid(65534) || setuid(65534)) perror("setuid");
    long rc = execve(buf, args, remote_env());
    int err = errno;
    kill(holder, SIGKILL);
    report(mode, rc, err);
    return 0;
  }
  if (!strcmp(mode, "e2big")) {
    size_t n = 3 << 20;
    char *big = malloc(n + 1);
    memset(big, 'x', n);
    big[n] = 0;
    char *bigargs[] = {buf, big, NULL};
    long rc = execve(buf, bigargs, remote_env());
    report(mode, rc, errno);
    return 0;
  }
  if (!strcmp(mode, "asuser") && argc >= 3) {
    struct rlimit nofile = {77, 77};
    setrlimit(RLIMIT_NOFILE, &nofile);
    umask(077);
    if (setgroups(0, NULL) || setgid(65534) || setuid(65534)) perror("setuid");
    execve(argv[2], argv + 2, remote_env());
    perror("execve");
    return 127;
  }
  if (!strcmp(mode, "nonblock") && argc >= 3) {
    fcntl(0, F_SETFL, fcntl(0, F_GETFL) | O_NONBLOCK);
    execve(argv[2], argv + 2, remote_env());
    perror("execve");
    return 127;
  }
  if (!strcmp(mode, "bare") && argc == 3) {
    char *bargs[] = {argv[2], NULL};
    execve(argv[2], bargs, remote_env());
    perror("execve");
    return 127;
  }
  return 2;
}
