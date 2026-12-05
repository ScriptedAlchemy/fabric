// pin <hex CPU mask> <command> [args...]: run a command with that CPU affinity.
// pin job <command> [args...]: run it as a session of its own, as a shell or a
// CI runner starts a job, with no affinity.
// The guest's BusyBox has no taskset or setsid. Build it static for AArch64 Linux:
//   gcc -O2 -static -o pin lab/demos/fabric/pin.c
#define _GNU_SOURCE
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	cpu_set_t set;
	unsigned long mask;

	if (argc < 3)
		return 2;
	if (!strcmp(argv[1], "job")) {
		// A process group leader cannot start a session; its child can.
		if (setsid() < 0) {
			int status;
			pid_t child = fork();

			if (child < 0) {
				perror("fork");
				return 1;
			}
			if (child) {
				waitpid(child, &status, 0);
				return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
			}
			setsid();
		}
		execvp(argv[2], argv + 2);
		perror(argv[2]);
		return 127;
	}
	mask = strtoul(argv[1], NULL, 16);
	CPU_ZERO(&set);
	for (int cpu = 0; cpu < 64; cpu++)
		if (mask >> cpu & 1)
			CPU_SET(cpu, &set);
	if (sched_setaffinity(0, sizeof(set), &set)) {
		perror("sched_setaffinity");
		return 1;
	}
	execvp(argv[2], argv + 2);
	perror(argv[2]);
	return 127;
}
