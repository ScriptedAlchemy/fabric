#define _GNU_SOURCE
#include "writeback.h"
#include <assert.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void)
{
    struct stat info;
    int file = open("destination", O_CREAT | O_EXCL | O_RDWR, 0600);
    assert(file >= 0);
    assert(preallocate_destination(file, 4096));
    assert(!fstat(file, &info) && info.st_size == 4096 && info.st_blocks > 0);
    assert(pwrite(file, "data", 4, 0) == 4);
    assert(!preallocate_destination(file, 8192));
    assert(start_writeback(file, 0, 4096));
    assert(finish_writeback(file, 0, 4096));
    assert(!fstat(file, &info) && info.st_size == 4096);
    assert(!close(file));
    assert(!start_writeback(-1, 0, 4096));
    assert(!finish_writeback(-1, 0, 4096));

    // A memfd is a regular file backed by tmpfs, even on hosts without /dev/shm.
    int memory = memfd_create("destination", MFD_CLOEXEC);
    assert(memory >= 0);
    assert(!preallocate_destination(memory, 4096));
    assert(!fstat(memory, &info) && info.st_size == 0);
    assert(!close(memory));
    return 0;
}
