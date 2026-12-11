#define _GNU_SOURCE
#include "protocol.h"
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <sys/stat.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/types.h>
#include <unistd.h>

static void fail(int err) {
    int e = err ? err : EINVAL;
    dprintf(3, "%d\n", e);
    _exit(126);
}

int main(void) {
    static char line[SHIM_FRAME_MAX + 1];
    size_t n = 0;
    for (;;) {
        if (n >= sizeof line - 1) fail(E2BIG);
        ssize_t r = read(3, line + n, sizeof line - 1 - n);
        if (r == 0) break;
        if (r < 0) { if (errno == EINTR) continue; fail(errno); }
        n += (size_t)r;
        if (memchr(line, '\n', n)) break;
    }
    char *nl = memchr(line, '\n', n);
    if (nl) *nl = 0;
    else line[n] = 0;

    char *path = shim_field_string(line, n, "path");
    char **argv = shim_string_array(line, n, "argv");
    char **env = shim_string_array(line, n, "env");
    char *cwd = shim_field_string(line, n, "cwd");
    if (!path || !argv || !env) fail(EINVAL);
    if (cwd && *cwd && chdir(cwd) != 0) fail(errno);

    /* Apply rlimits in wire order. The contract gives resources 0..15 and no duplicates. */
    struct shim_json root = {line, n, 0};
    shim_json_expect(&root, '{');
    while (1) {
        shim_json_ws(&root);
        if (shim_json_peek(&root) == '}') break;
        char *key = shim_json_string(&root);
        shim_json_expect(&root, ':');
        if (strcmp(key, "rlimits") == 0) {
            shim_json_expect(&root, '[');
            shim_json_ws(&root);
            while (shim_json_peek(&root) != ']') {
                shim_json_expect(&root, '{');
                int resource = -1;
                long long soft = RLIM_INFINITY, hard = RLIM_INFINITY;
                int has_soft = 0, has_hard = 0;
                while (1) {
                    shim_json_ws(&root);
                    if (shim_json_peek(&root) == '}') break;
                    char *rk = shim_json_string(&root);
                    shim_json_expect(&root, ':');
                    if (strcmp(rk, "resource") == 0) resource = (int)shim_json_number(&root);
                    else if (strcmp(rk, "soft") == 0) {
                        shim_json_ws(&root);
                        if (shim_json_peek(&root) == 'n') {
                            while (shim_json_peek(&root) != ',' && shim_json_peek(&root) != '}') root.p++;
                        } else { soft = shim_json_number(&root); has_soft = 1; }
                    } else if (strcmp(rk, "hard") == 0) {
                        shim_json_ws(&root);
                        if (shim_json_peek(&root) == 'n') {
                            while (shim_json_peek(&root) != ',' && shim_json_peek(&root) != '}') root.p++;
                        } else { hard = shim_json_number(&root); has_hard = 1; }
                    } else {
                        shim_json_skip(&root);
                    }
                    free(rk);
                    shim_json_ws(&root);
                    if (shim_json_peek(&root) == ',') root.p++;
                    else break;
                }
                shim_json_expect(&root, '}');
                if (resource >= 0 && resource < 16) {
                    struct rlimit lim = {
                        has_soft ? (rlim_t)soft : RLIM_INFINITY,
                        has_hard ? (rlim_t)hard : RLIM_INFINITY,
                    };
                    if (setrlimit(resource, &lim) != 0) fail(errno);
                }
                shim_json_ws(&root);
                if (shim_json_peek(&root) == ',') root.p++;
                else break;
            }
            shim_json_expect(&root, ']');
        } else {
            shim_json_skip(&root);
        }
        free(key);
        shim_json_ws(&root);
        if (shim_json_peek(&root) == ',') root.p++;
        else if (shim_json_peek(&root) == '}') break;
    }

    int found = 0;
    long long umask_value = shim_field_int(line, n, "umask", &found);
    if (found) umask((mode_t)umask_value);

    if (shim_field_is_string(line, n, "groups") || strstr(line, "\"groups\":[")) {
        struct shim_json g = {line, n, 0};
        shim_json_expect(&g, '{');
        while (1) {
            shim_json_ws(&g);
            if (shim_json_peek(&g) == '}') break;
            char *key = shim_json_string(&g);
            shim_json_expect(&g, ':');
            if (strcmp(key, "groups") == 0) {
                shim_json_expect(&g, '[');
                gid_t groups[64];
                int count = 0;
                shim_json_ws(&g);
                while (shim_json_peek(&g) != ']') {
                    if (count == 64) fail(EINVAL);
                    groups[count++] = (gid_t)shim_json_number(&g);
                    shim_json_ws(&g);
                    if (shim_json_peek(&g) == ',') g.p++;
                    else break;
                }
                shim_json_expect(&g, ']');
                if (setgroups(count, groups) != 0) fail(errno);
            } else {
                shim_json_skip(&g);
            }
            free(key);
            shim_json_ws(&g);
            if (shim_json_peek(&g) == ',') g.p++;
            else break;
        }
    }

    found = 0;
    long long gid = shim_field_int(line, n, "gid", &found);
    if (found && gid != (long long)getegid() && setgid((gid_t)gid) != 0) fail(errno);
    found = 0;
    long long uid = shim_field_int(line, n, "uid", &found);
    if (found && uid != (long long)geteuid() && setuid((uid_t)uid) != 0) fail(errno);

    (void)fcntl(3, F_SETFD, FD_CLOEXEC);
    (void)fcntl(4, F_SETFD, FD_CLOEXEC);
    execve(path, argv, env);
    fail(errno);
}
