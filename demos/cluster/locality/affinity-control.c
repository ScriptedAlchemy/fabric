// Link only into the benchmark control with -Wl,--wrap=sched_setaffinity.
#define _GNU_SOURCE
#include <sched.h>
int __wrap_sched_setaffinity(pid_t pid, size_t size, const cpu_set_t *set) {
    (void)pid;
    (void)size;
    (void)set;
    return 0;
}
