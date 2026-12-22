#include <stdio.h>
#include <stdlib.h>
#include <sys/sysctl.h>

/* Print the arguments and environment of the process named by its ID, one string per line. */
int main(int argc, char **argv) {
  static char buffer[1 << 20];
  int name[] = {CTL_KERN, KERN_PROCARGS2, argc > 1 ? atoi(argv[1]) : 0};
  size_t length = sizeof buffer;
  if (sysctl(name, 3, buffer, &length, NULL, 0)) {
    perror("sysctl");
    return 1;
  }
  for (size_t index = sizeof(int); index < length; index++) putchar(buffer[index] ? buffer[index] : '\n');
  return 0;
}
