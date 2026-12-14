#include <errno.h>
#include <stdio.h>
#include <sys/mman.h>
#include <unistd.h>

int main(void)
{
	const size_t bytes = 128 * 1024 * 1024;
	const long page_size = sysconf(_SC_PAGESIZE);
	volatile unsigned char *memory;
	char byte;

	if (page_size <= 0)
		return 1;
	memory = mmap(NULL, bytes, PROT_READ | PROT_WRITE,
		      MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (memory == MAP_FAILED) {
		perror("mmap");
		return 1;
	}
	for (size_t offset = 0; offset < bytes; offset += page_size)
		memory[offset] = 1;
	if (puts("ready") == EOF || fflush(stdout) == EOF)
		return 1;
	ssize_t count;
	do {
		count = read(STDIN_FILENO, &byte, 1);
	} while (count < 0 && errno == EINTR);
	return count < 0;
}
