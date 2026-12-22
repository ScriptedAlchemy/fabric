#define _GNU_SOURCE
#include "protocol.h"

#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

#define GROUPS_MAX 64
#define LIMITS_MAX 16
#define LIMIT_VALUE_MAX ((UINT64_C(1) << 53) - 1)

struct limit {
    int resource;
    struct rlimit value;
};

static _Noreturn void fail(int err) {
    dprintf(3, "%d\n", err ? err : EINVAL);
    _exit(126);
}

_Noreturn void shim_invalid(void) {
    fail(EINVAL);
}

static size_t parse_groups(struct shim_json *j, gid_t groups[GROUPS_MAX]) {
    size_t count = 0;
    shim_json_expect(j, '[');
    bool first = true;
    while (shim_json_next(j, ']', &first)) {
        if (count == GROUPS_MAX) shim_invalid();
        groups[count++] = (gid_t)shim_json_uint(j, UINT32_MAX);
    }
    return count;
}

static rlim_t parse_limit_value(struct shim_json *j) {
    return shim_json_null(j) ? RLIM_INFINITY : (rlim_t)shim_json_uint(j, LIMIT_VALUE_MAX);
}

static size_t parse_limits(struct shim_json *j, struct limit limits[LIMITS_MAX]) {
    size_t count = 0;
    bool seen[LIMITS_MAX] = {0};
    shim_json_expect(j, '[');
    bool first = true;
    while (shim_json_next(j, ']', &first)) {
        struct limit limit = {.resource = -1};
        bool soft = false, hard = false;
        shim_json_expect(j, '{');
        bool first_field = true;
        while (shim_json_next(j, '}', &first_field)) {
            char *key = shim_json_string(j);
            shim_json_expect(j, ':');
            if (!strcmp(key, "resource") && limit.resource < 0) {
                limit.resource = (int)shim_json_uint(j, LIMITS_MAX - 1);
            } else if (!strcmp(key, "soft") && !soft) {
                limit.value.rlim_cur = parse_limit_value(j);
                soft = true;
            } else if (!strcmp(key, "hard") && !hard) {
                limit.value.rlim_max = parse_limit_value(j);
                hard = true;
            } else {
                shim_invalid();
            }
            free(key);
        }
        if (limit.resource < 0 || !soft || !hard || seen[limit.resource]) shim_invalid();
        seen[limit.resource] = true;
        limits[count++] = limit;
    }
    return count;
}

static void apply_groups(gid_t groups[GROUPS_MAX], size_t count) {
    gid_t current[GROUPS_MAX];
    int n = getgroups(GROUPS_MAX, current);
    if (n == (int)count && !memcmp(current, groups, count * sizeof(*groups))) return;
    if (setgroups(count, groups) != 0) fail(errno);
}

int main(void) {
    static char line[SHIM_FRAME_MAX];
    struct shim_reader reader = {.fd = 3};
    int n = shim_read_line(&reader, line, 0);
    if (n < 0) shim_invalid();

    char *type = NULL, *path = NULL, *cwd = NULL, **argv = NULL, **env = NULL;
    uint64_t uid = UINT64_MAX, gid = UINT64_MAX, mask = UINT64_MAX;
    gid_t groups[GROUPS_MAX];
    size_t group_count = 0;
    bool has_groups = false;
    struct limit limits[LIMITS_MAX];
    size_t limit_count = 0;
    bool has_limits = false;

    struct shim_json j = {line, (size_t)n, 0};
    shim_json_expect(&j, '{');
    bool first = true;
    while (shim_json_next(&j, '}', &first)) {
        char *key = shim_json_string(&j);
        shim_json_expect(&j, ':');
        if (!strcmp(key, "t") && !type) type = shim_json_string(&j);
        else if (!strcmp(key, "path") && !path) path = shim_json_string(&j);
        else if (!strcmp(key, "cwd") && !cwd) cwd = shim_json_string(&j);
        else if (!strcmp(key, "argv") && !argv) argv = shim_json_strings(&j);
        else if (!strcmp(key, "env") && !env) env = shim_json_strings(&j);
        else if (!strcmp(key, "uid") && uid == UINT64_MAX) uid = shim_json_uint(&j, UINT32_MAX);
        else if (!strcmp(key, "gid") && gid == UINT64_MAX) gid = shim_json_uint(&j, UINT32_MAX);
        else if (!strcmp(key, "umask") && mask == UINT64_MAX) mask = shim_json_uint(&j, 0777);
        else if (!strcmp(key, "groups") && !has_groups) {
            group_count = parse_groups(&j, groups);
            has_groups = true;
        } else if (!strcmp(key, "rlimits") && !has_limits) {
            limit_count = parse_limits(&j, limits);
            has_limits = true;
        } else if (!strcmp(key, "id") || !strcmp(key, "root") || !strcmp(key, "target") || !strcmp(key, "stdin") ||
                   !strcmp(key, "supervise") || !strcmp(key, "sockets")) {
            shim_json_skip(&j);
        } else {
            shim_invalid();
        }
        free(key);
    }
    if (j.p != j.n || !type || strcmp(type, "spawn") || !path || !*path || !cwd || !argv || !env)
        shim_invalid();
    free(type);
    if (*cwd && chdir(cwd) != 0) fail(errno);

    for (size_t i = 0; i < limit_count; i++) {
        struct limit l = limits[i];
        if (setrlimit(l.resource, &l.value) != 0) fail(errno);
    }
    if (mask != UINT64_MAX) umask((mode_t)mask);
    if (has_groups) apply_groups(groups, group_count);
    if (gid != UINT64_MAX && gid != getegid() && setgid((gid_t)gid) != 0) fail(errno);
    if (uid != UINT64_MAX && uid != geteuid() && setuid((uid_t)uid) != 0) fail(errno);

    if (fcntl(3, F_SETFD, FD_CLOEXEC) != 0) fail(errno);
    /* Descriptor 4 carries the executable memfd in the embedded build. */
    if (fcntl(4, F_SETFD, FD_CLOEXEC) != 0 && errno != EBADF) fail(errno);
    execve(path, argv, env);
    fail(errno);
}
