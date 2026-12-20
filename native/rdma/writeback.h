#pragma once
#include <stdbool.h>
#include <sys/types.h>

bool preallocate_destination(int fd, size_t bytes);
bool start_writeback(int file, off_t offset, size_t length);
bool finish_writeback(int file, off_t offset, size_t length);
