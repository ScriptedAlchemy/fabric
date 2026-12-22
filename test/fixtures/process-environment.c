#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>

/* Read the process named by its ID through every sysctl that describes one. Print the name of each call that
   answers, and "environment" if its answer holds the second argument. Exit 1 if none answers. */
int main(int argc, char **argv) {
  static char buffer[1 << 20];
  if (argc != 3) return 2;
  int id = atoi(argv[1]), answered = 0;
  struct { const char *name; int count; int mib[4]; } calls[] = {
    {"KERN_PROCARGS", 3, {CTL_KERN, KERN_PROCARGS, id}},
    {"KERN_PROCARGS2", 3, {CTL_KERN, KERN_PROCARGS2, id}},
    {"KERN_PROC", 4, {CTL_KERN, KERN_PROC, KERN_PROC_PID, id}},
  };
  for (size_t index = 0; index < sizeof calls / sizeof *calls; index++) {
    size_t length = sizeof buffer;
    if (sysctl(calls[index].mib, calls[index].count, buffer, &length, NULL, 0)) continue;
    answered = 1;
    printf("%s%s\n", calls[index].name, memmem(buffer, length, argv[2], strlen(argv[2])) ? " environment" : "");
  }
  return !answered;
}
