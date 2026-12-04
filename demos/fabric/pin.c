// pin <hex CPU mask> <command> [args...]: run a command with that CPU affinity.
// The guest's BusyBox has no taskset. Build it static for AArch64 Linux:
//   gcc -O2 -static -o pin demos/fabric/pin.c
#define _GNU_SOURCE
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	cpu_set_t set;
	unsigned long mask;

	if (argc < 3)
		return 2;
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
