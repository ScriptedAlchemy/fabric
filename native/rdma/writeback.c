/* Only disk allocation and writeback need GNU extensions. Keep numeric
   parsing in C11 mode so newer glibc headers do not require C23 symbols. */
#define _GNU_SOURCE
#include "writeback.h"
#include <fcntl.h>
#include <linux/magic.h>
#include <sys/stat.h>
#include <sys/vfs.h>

static bool on_memory_filesystem(int file)
{
    struct statfs backing;
    return fstatfs(file, &backing) || backing.f_type == TMPFS_MAGIC || backing.f_type == RAMFS_MAGIC ||
        backing.f_type == HUGETLBFS_MAGIC;
}

bool preallocate_destination(int fd, size_t bytes)
{
    struct stat info;
    return !fstat(fd, &info) && S_ISREG(info.st_mode) && !info.st_size && !on_memory_filesystem(fd) &&
        !fallocate(fd, 0, 0, (off_t)bytes);
}

bool start_writeback(int file, off_t offset, size_t length)
{
    return !sync_file_range(file, offset, length, SYNC_FILE_RANGE_WRITE);
}

bool finish_writeback(int file, off_t offset, size_t length)
{
    return !sync_file_range(file, offset, length, SYNC_FILE_RANGE_WAIT_BEFORE | SYNC_FILE_RANGE_WRITE | SYNC_FILE_RANGE_WAIT_AFTER);
}
