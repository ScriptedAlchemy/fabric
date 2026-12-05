// unit-check [children] [MiB] [rounds]: anonymous memory stays correct and is
// returned. Each round the parent fills a shared-before-fork buffer, then
// forks the children; each child rewrites that buffer (copy-on-write faults),
// fills its own fresh anonymous region (first-touch faults), and checks both
// against the values it wrote. The parent waits for all, then prints the
// /proc/meminfo MemFree it saw before the first and after the last round, and
// the pages on per-CPU free lists (/proc/zoneinfo "count:"), which MemFree
// leaves out.
// Build it static for AArch64 Linux:
//   gcc -O2 -static -o unit-check lab/demos/fabric/unit-check.c
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>

static long mem_free_kib(void)
{
	char line[128];
	long kib = -1;
	FILE *f = fopen("/proc/meminfo", "r");

	while (f && fgets(line, sizeof(line), f))
		if (sscanf(line, "MemFree: %ld kB", &kib) == 1)
			break;
	if (f)
		fclose(f);
	return kib;
}

static long pcp_pages(void)
{
	char line[128];
	long pages = 0, n;
	FILE *f = fopen("/proc/zoneinfo", "r");

	if (!f)
		return -1;
	while (fgets(line, sizeof(line), f))
		if (sscanf(line, " count: %ld", &n) == 1)
			pages += n;
	fclose(f);
	return pages;
}

static uint64_t value(uint64_t i, uint64_t seed)
{
	uint64_t x = (i + 1) * 0x9e3779b97f4a7c15ull ^ seed;

	x ^= x >> 31;
	return x * 0xbf58476d1ce4e5b9ull;
}

// Fill @words words, then read them back. Returns the number that differ and
// the checksum of what was read.
static size_t fill_check(uint64_t *p, size_t words, uint64_t seed, uint64_t *sum)
{
	size_t bad = 0;

	for (size_t i = 0; i < words; i++)
		p[i] = value(i, seed);
	*sum = 0;
	for (size_t i = 0; i < words; i++) {
		*sum += p[i];
		bad += p[i] != value(i, seed);
	}
	return bad;
}

static uint64_t expected(size_t words, uint64_t seed)
{
	uint64_t sum = 0;

	for (size_t i = 0; i < words; i++)
		sum += value(i, seed);
	return sum;
}

int main(int argc, char **argv)
{
	int children = argc > 1 ? atoi(argv[1]) : 8;
	size_t bytes = (size_t)(argc > 2 ? atoi(argv[2]) : 8) << 20, words = bytes / 8;
	int rounds = argc > 3 ? atoi(argv[3]) : 1, failed = 0;
	size_t shared_words = (1 << 20) / 8;
	long before = mem_free_kib(), pcp_before = pcp_pages();

	for (int round = 0; round < rounds; round++) {
		uint64_t *shared = mmap(NULL, shared_words * 8, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
		uint64_t sum;

		if (shared == MAP_FAILED || fill_check(shared, shared_words, 1000 + round, &sum)) {
			fprintf(stderr, "parent fill failed\n");
			return 1;
		}
		for (int c = 0; c < children; c++) {
			pid_t pid = fork();

			if (pid < 0) {
				perror("fork");
				return 1;
			}
			if (!pid) {
				uint64_t seed = (uint64_t)round << 32 | c, own, cow;
				uint64_t *p = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
				size_t bad;

				if (p == MAP_FAILED)
					_exit(3);
				// The parent's values must still be there before this child's copy-on-write.
				for (size_t i = 0; i < shared_words; i++)
					if (shared[i] != value(i, 1000 + round))
						_exit(4);
				bad = fill_check(shared, shared_words, ~seed, &cow) + fill_check(p, words, seed, &own);
				if (bad || own != expected(words, seed) || cow != expected(shared_words, ~seed))
					_exit(5);
				_exit(0);
			}
		}
		for (int c = 0; c < children; c++) {
			int status;

			if (wait(&status) < 0 || !WIFEXITED(status) || WEXITSTATUS(status)) {
				fprintf(stderr, "round %d: child status %#x\n", round, status);
				failed++;
			}
		}
		// The children's writes must not reach the parent's copy.
		for (size_t i = 0; i < shared_words; i++)
			if (shared[i] != value(i, 1000 + round)) {
				fprintf(stderr, "round %d: parent page changed\n", round);
				failed++;
				break;
			}
		munmap(shared, shared_words * 8);
	}
	printf("children %d MiB %zu rounds %d failed %d memfree_before_kib %ld memfree_after_kib %ld pcp_before_pages %ld pcp_after_pages %ld\n",
	       children, bytes >> 20, rounds, failed, before, mem_free_kib(), pcp_before, pcp_pages());
	return failed ? 1 : 0;
}
