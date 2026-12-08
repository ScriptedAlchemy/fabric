// Run ordinary commands in parallel inside one Linux guest. Each available CPU
// contributes one slot. Children inherit affinity to their slot's NUMA node.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

struct slot {
    cpu_set_t home;
    pid_t pid;
};

static int node_of(int cpu) {
    char path[128];
    snprintf(path, sizeof(path), "/sys/devices/system/cpu/cpu%d", cpu);
    DIR *dir = opendir(path);
    if (!dir) return -1;
    int node = -1;
    struct dirent *entry;
    while ((entry = readdir(dir))) {
        char extra;
        if (sscanf(entry->d_name, "node%d%c", &node, &extra) == 1) break;
        node = -1;
    }
    closedir(dir);
    return node;
}

int main(int argc, char **argv) {
    int separator = 1;
    while (separator < argc && strcmp(argv[separator], ":::")) separator++;
    if (separator < 2 || separator + 1 >= argc) {
        fprintf(stderr, "Usage: fabric-map COMMAND [ARG ...] ::: ITEM [ITEM ...]\n");
        return 2;
    }
    cpu_set_t allowed;
    if (sched_getaffinity(0, sizeof(allowed), &allowed)) {
        perror("sched_getaffinity");
        return 1;
    }
    int cpus[CPU_SETSIZE], nodes[CPU_SETSIZE], count = 0;
    struct slot slots[CPU_SETSIZE] = {0};
    for (int cpu = 0; cpu < CPU_SETSIZE; cpu++) {
        if (!CPU_ISSET(cpu, &allowed)) continue;
        cpus[count] = cpu;
        nodes[count++] = node_of(cpu);
    }
    // Stripe initial submissions across nodes, including short batches.
    int order[CPU_SETSIZE], used[CPU_SETSIZE] = {0}, next = 0;
    while (next < count) {
        int start = next;
        for (int i = 0; i < count; i++) {
            if (used[i]) continue;
            int j = start;
            while (j < next && nodes[order[j]] != nodes[i]) j++;
            if (j != next) continue;
            order[next++] = i;
            used[i] = 1;
        }
    }
    for (int i = 0; i < count; i++) {
        for (int j = 0; j < count; j++)
            if (nodes[j] == nodes[order[i]]) CPU_SET(cpus[j], &slots[i].home);
    }
    int item = separator + 1, active = 0, status = 0;
    while ((!status && item < argc) || active) {
        for (int i = 0; !status && item < argc && i < count; i++) {
            if (slots[i].pid) continue;
            pid_t pid = fork();
            if (pid == 0) {
                if (sched_setaffinity(0, sizeof(slots[i].home), &slots[i].home)) {
                    perror("sched_setaffinity");
                    _exit(126);
                }
                argv[separator] = argv[item];
                argv[separator + 1] = NULL;
                execvp(argv[1], argv + 1);
                perror(argv[1]);
                _exit(127);
            }
            if (pid < 0) { perror("fork"); status = 1; break; }
            slots[i].pid = pid;
            active++;
            item++;
        }
        if (!active) break;
        int result;
        pid_t done;
        do { done = wait(&result); } while (done < 0 && errno == EINTR);
        if (done < 0) { perror("wait"); return 1; }
        for (int i = 0; i < count; i++)
            if (slots[i].pid == done) slots[i].pid = 0;
        active--;
        if (!status)
            status = WIFEXITED(result) ? WEXITSTATUS(result) : 128 + WTERMSIG(result);
    }
    return status;
}
