/* Inspect what reaches Linux without needing permission to change the host's IDs or limits. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/types.h>
#include <unistd.h>

uid_t __wrap_geteuid(void) { return 4294967294u; }
gid_t __wrap_getegid(void) { return 2147483648u; }

int __wrap_setuid(uid_t uid) {
    printf("uid %u\n", uid);
    return 0;
}

int __wrap_setgid(gid_t gid) {
    printf("gid %u\n", gid);
    return 0;
}

int __wrap_setgroups(size_t n, const gid_t *groups) {
    printf("groups %zu", n);
    for (size_t i = 0; i < n; i++) printf(" %u", groups[i]);
    putchar('\n');
    return 0;
}

mode_t __wrap_umask(mode_t mask) {
    printf("umask %u\n", mask);
    return 0;
}

int __wrap_setrlimit(int resource, const struct rlimit *limit) {
    printf("limit %d %llu %llu\n", resource,
           (unsigned long long)limit->rlim_cur, (unsigned long long)limit->rlim_max);
    return 0;
}

static void print_vector(char *const values[]) {
    for (size_t i = 0; values[i]; i++) {
        printf("%s", values[i]);
        putchar(0);
    }
}

int __wrap_execve(const char *path, char *const argv[], char *const env[]) {
    printf("exec %s %d %d\n", path, fcntl(3, F_GETFD), fcntl(4, F_GETFD));
    print_vector(argv);
    putchar(0);
    print_vector(env);
    fflush(stdout);
    errno = ENOENT;
    return -1;
}
