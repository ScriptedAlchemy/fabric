#define _DEFAULT_SOURCE
#include "memory.h"

#include <endian.h>
#include <errno.h>
#include <limits.h>
#include <linux/kvm.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

#define RAM_FRAME UINT64_C(0x46414252414d0001)

static int fail(int error)
{
    errno = error;
    return -1;
}

static size_t bitmap_bytes(const struct fabric_ram *ram)
{
    return ((ram->bytes / ram->page_size + 63) / 64) * 8;
}

static bool selected(const struct fabric_ram *ram, size_t page)
{
    return (ram->dirty[page / 8] & (1u << (page % 8))) != 0;
}

int fabric_ram_open(struct fabric_ram *ram, int vm_fd, uint32_t slot, uint64_t gpa,
                    size_t bytes, bool initially_active)
{
    long page = sysconf(_SC_PAGESIZE);
    if (!ram || vm_fd < 0 || page <= 0 || !bytes || bytes % page || gpa % page ||
        bytes > UINT64_MAX - gpa)
        return fail(EINVAL);
    *ram = (struct fabric_ram){.vm_fd = vm_fd, .slot = slot, .gpa = gpa,
        .bytes = bytes, .page_size = (size_t)page, .active = initially_active};
    size_t bitmap = bitmap_bytes(ram);
    ram->host_dirty = calloc(1, bitmap);
    ram->dirty = calloc(1, bitmap);
    if (ram->host_dirty && ram->dirty) {
        void *base = mmap(NULL, bytes, PROT_READ | PROT_WRITE,
                          MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (base != MAP_FAILED) {
            struct kvm_userspace_memory_region region = {
                .slot = slot, .flags = KVM_MEM_LOG_DIRTY_PAGES, .guest_phys_addr = gpa,
                .memory_size = bytes, .userspace_addr = (uintptr_t)base,
            };
            if (ioctl(vm_fd, KVM_SET_USER_MEMORY_REGION, &region) == 0) {
                ram->base = base;
                return 0;
            }
            int error = errno;
            munmap(base, bytes);
            errno = error;
        }
    }
    int error = errno;
    free(ram->dirty);
    free(ram->host_dirty);
    *ram = (struct fabric_ram){0};
    return fail(error);
}

int fabric_ram_mark(struct fabric_ram *ram, size_t offset, size_t length)
{
    if (!ram || !ram->base || offset > ram->bytes || length > ram->bytes - offset)
        return fail(EINVAL);
    if (!ram->active || ram->failed)
        return fail(EPERM);
    if (length) {
        size_t last = (offset + length - 1) / ram->page_size;
        for (size_t page = offset / ram->page_size; page <= last; ++page)
            __atomic_fetch_or(&ram->host_dirty[page / 8], 1u << (page % 8),
                              __ATOMIC_RELAXED);
    }
    return 0;
}

static int transfer(int fd, void *buffer, size_t bytes, bool sending)
{
    unsigned char *p = buffer;
    while (bytes) {
        size_t n = bytes > SSIZE_MAX ? SSIZE_MAX : bytes;
        ssize_t done = sending ? write(fd, p, n) : read(fd, p, n);
        if (done == 0)
            return fail(ECONNRESET);
        if (done < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        p += done;
        bytes -= done;
    }
    return 0;
}

static int transfer_pages(struct fabric_ram *ram, int fd, bool full, bool sending)
{
    size_t count = ram->bytes / ram->page_size;
    if (full) {
        if (transfer(fd, ram->base, ram->bytes, sending))
            return -1;
        ram->last_pages = count;
        return 0;
    }
    for (size_t page = 0; page < count;) {
        if (!selected(ram, page)) {
            ++page;
            continue;
        }
        size_t start = page;
        while (++page < count && selected(ram, page))
            ;
        size_t pages = page - start;
        if (transfer(fd, (char *)ram->base + start * ram->page_size,
                     pages * ram->page_size, sending))
            return -1;
        ram->last_pages += pages;
    }
    return 0;
}

int fabric_ram_send(struct fabric_ram *ram, int fd, bool full)
{
    if (!ram || !ram->base || fd < 0)
        return fail(EINVAL);
    if (!ram->active || ram->failed)
        return fail(EPERM);
    ram->active = false;
    ram->failed = true;
    ram->last_pages = 0;
    if (ram->generation == UINT64_MAX)
        return fail(EOVERFLOW);
    full |= ram->generation == 0;
    size_t bitmap = bitmap_bytes(ram);
    memset(ram->dirty, 0, bitmap);
    struct kvm_dirty_log log = {.slot = ram->slot, .dirty_bitmap = ram->dirty};
    if (ioctl(ram->vm_fd, KVM_GET_DIRTY_LOG, &log) != 0)
        return -1;
    for (size_t i = 0; i < bitmap; ++i)
        ram->dirty[i] |= ram->host_dirty[i];
    uint64_t header[] = {htobe64(RAM_FRAME), htobe64(ram->generation + 1),
        htobe64(ram->gpa), htobe64(ram->bytes), htobe64(ram->page_size), htobe64(full)};
    if (transfer(fd, header, sizeof(header), true) ||
        (!full && transfer(fd, ram->dirty, bitmap, true)) ||
        transfer_pages(ram, fd, full, true))
        return -1;
    memset(ram->host_dirty, 0, bitmap);
    ++ram->generation;
    ram->failed = false;
    return 0;
}

int fabric_ram_receive(struct fabric_ram *ram, int fd)
{
    if (!ram || !ram->base || fd < 0)
        return fail(EINVAL);
    if (ram->active || ram->failed)
        return fail(EPERM);
    ram->failed = true;
    ram->last_pages = 0;
    uint64_t header[6];
    if (transfer(fd, header, sizeof(header), false))
        return -1;
    uint64_t full = be64toh(header[5]);
    if (be64toh(header[0]) != RAM_FRAME || ram->generation == UINT64_MAX ||
        be64toh(header[1]) != ram->generation + 1 || be64toh(header[2]) != ram->gpa ||
        be64toh(header[3]) != ram->bytes || be64toh(header[4]) != ram->page_size ||
        full > 1 || (!ram->generation && !full))
        return fail(EPROTO);
    if (!full) {
        size_t bitmap = bitmap_bytes(ram);
        if (transfer(fd, ram->dirty, bitmap, false))
            return -1;
        for (size_t i = ram->bytes / ram->page_size; i < bitmap * 8; ++i)
            if (selected(ram, i))
                return fail(EPROTO);
    }
    if (transfer_pages(ram, fd, full != 0, false))
        return -1;
    ++ram->generation;
    ram->failed = false;
    ram->active = true;
    return 0;
}

int fabric_ram_close(struct fabric_ram *ram)
{
    if (!ram || !ram->base)
        return fail(EINVAL);
    struct kvm_userspace_memory_region region = {
        .slot = ram->slot, .guest_phys_addr = ram->gpa,
    };
    if (ioctl(ram->vm_fd, KVM_SET_USER_MEMORY_REGION, &region) != 0)
        return -1;
    int rc = munmap(ram->base, ram->bytes);
    free(ram->host_dirty);
    free(ram->dirty);
    *ram = (struct fabric_ram){0};
    return rc;
}
