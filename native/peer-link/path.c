#define _GNU_SOURCE
#include "path.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static bool utf8(const unsigned char *text, size_t size)
{
    while (size) {
        unsigned byte = *text++;
        size--;
        if (byte < 0x80) continue;
        unsigned count = byte < 0xe0 ? 1 : byte < 0xf0 ? 2 : 3;
        if (byte < 0xc2 || byte > 0xf4 || count > size) return false;
        const unsigned next = *text;
        if ((byte == 0xe0 && next < 0xa0) || (byte == 0xed && next >= 0xa0) ||
            (byte == 0xf0 && next < 0x90) || (byte == 0xf4 && next > 0x8f)) return false;
        size -= count;
        while (count--) if ((*text++ & 0xc0) != 0x80) return false;
    }
    return true;
}

int path_command(const void *body, size_t size, struct path_command *command)
{
    const unsigned char *bytes = body;
    if (size < 2 || size > peer_path_max + 2 || bytes[0] < path_getattr || bytes[0] > path_claim_mapping) return EINVAL;
    command->operation = bytes[0];
    command->flags = bytes[1];
    if (command->operation != path_open && command->operation != path_walk && command->operation != path_lock && command->operation != path_get_lock && command->flags) return EINVAL;
    if (command->operation == path_walk && (!command->flags || command->flags > peer_walk_names)) return EINVAL;
    if (command->operation == path_file_getattr || command->operation == path_close) {
        if (size != 6) return EINVAL;
        memcpy(&command->handle, bytes + 2, sizeof(command->handle));
        return command->handle ? 0 : EINVAL;
    }
    if (command->operation == path_lock || command->operation == path_get_lock) {
        if (size != 28) return EINVAL;
        command->lock.type = bytes[1];
        command->lock.block = bytes[2] != 0;
        if (bytes[2] > 1 || bytes[3] || command->lock.type > 2 ||
            (command->operation == path_get_lock && (command->lock.type == 2 || command->lock.block))) return EINVAL;
        memcpy(&command->handle, bytes + 4, sizeof(command->handle));
        memcpy(&command->lock.start, bytes + 8, sizeof(command->lock.start));
        memcpy(&command->lock.length, bytes + 16, sizeof(command->lock.length));
        memcpy(&command->lock.proc_id, bytes + 24, sizeof(command->lock.proc_id));
        const uint64_t max_safe_integer = (UINT64_C(1) << 53) - 1;
        if (command->lock.start > max_safe_integer || command->lock.length > max_safe_integer ||
            (command->lock.length && command->lock.length - 1 > max_safe_integer - command->lock.start)) return EINVAL;
        return command->handle ? 0 : EINVAL;
    }
    if (command->operation == path_claim_mapping) {
        if (size != 12 || bytes[2] || bytes[3]) return EINVAL;
        memcpy(&command->handle, bytes + 4, sizeof(command->handle));
        memcpy(&command->cache, bytes + 8, sizeof(command->cache));
        return command->handle && command->cache ? 0 : EINVAL;
    }
    if (command->operation == path_open &&
        (command->flags > 15 || !(command->flags & 3) || ((command->flags & 4) && !(command->flags & 2)))) return EINVAL;
    if (size < 3 || bytes[2] != '/' || memchr(bytes + 2, 0, size - 2) || !utf8(bytes + 2, size - 2)) return EINVAL;
    if (size == 3) {
        if (command->operation == path_walk) return EINVAL;
        if (command->operation == path_open) return EBUSY;
        strcpy(command->path, ".");
        return 0;
    }
    const unsigned char *part = bytes + 3;
    const unsigned char *end = bytes + size;
    unsigned components = 0;
    for (;;) {
        const unsigned char *slash = memchr(part, '/', end - part);
        const size_t count = (slash ? slash : end) - part;
        if (!count || count > 255 || (count == 1 && *part == '.') || (count == 2 && !memcmp(part, "..", 2))) return EINVAL;
        components++;
        if (!slash) break;
        part = slash + 1;
    }
    if (command->operation == path_walk && command->flags > components) return EINVAL;
    memcpy(command->path, bytes + 3, size - 3);
    command->path[size - 3] = 0;
    return 0;
}

int path_openat(int root, const char *path, uint64_t flags)
{
    struct open_how how = { .flags = flags | O_CLOEXEC, .resolve = RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS };
    return syscall(SYS_openat2, root, path, &how, sizeof(how));
}

/* When the file was created, in nanoseconds. 0 without a table of owners, which alone needs it, or when the filesystem
 * cannot say. */
static uint64_t born(int fd, uint64_t owners)
{
    struct statx info;
    if (!owners || statx(fd, "", AT_EMPTY_PATH, STATX_BTIME, &info) || !(info.stx_mask & STATX_BTIME)) return 0;
    return (uint64_t)info.stx_btime.tv_sec * 1000000000 + info.stx_btime.tv_nsec;
}

static const char *kind(const struct stat *info)
{
    return S_ISDIR(info->st_mode) ? "dir" : S_ISLNK(info->st_mode) ? "symlink" : "file";
}

static double milliseconds(struct timespec time, bool descriptor)
{
    const __int128 ns = (__int128)time.tv_sec * 1000000000 + time.tv_nsec;
    return descriptor ? (double)(ns / 1000000) + (double)(ns % 1000000) / 1000000 : (double)ns / 1000000;
}

/* Like nodeFs, omit host ownership for both path and descriptor attributes. An export with a table of guest owners
 * answers those. Otherwise the guest filesystem adapter supplies its default owner. */
static unsigned record(char *body, size_t room, const struct stat *info, uint64_t birth, bool descriptor, uint64_t owners)
{
    char owned[40] = "";
    struct file_owner owner;
    if (peer_owners_find(owners, info->st_dev, info->st_ino, birth, &owner))
        snprintf(owned, sizeof(owned), "\"uid\":%u,\"gid\":%u,", owner.uid, owner.gid);
    return snprintf(body, room, "{\"type\":\"%s\",%s\"mode\":%u,\"size\":\"%lld\","
        "\"dev\":\"%llu\",\"ino\":\"%llu\",\"nlink\":\"%llu\",\"atimeMs\":\"%.17g\",\"mtimeMs\":\"%.17g\",\"ctimeMs\":\"%.17g\"}",
        kind(info), owned, info->st_mode & 07777, (long long)info->st_size, (unsigned long long)info->st_dev,
        (unsigned long long)info->st_ino, (unsigned long long)info->st_nlink,
        milliseconds(info->st_atim, descriptor), milliseconds(info->st_mtim, descriptor), milliseconds(info->st_ctim, descriptor));
}

static unsigned attributes(char *body, const struct stat *info, uint64_t birth, bool descriptor, uint64_t owners)
{
    unsigned length = snprintf(body, peer_path_page, "{\"result\":");
    length += record(body + length, peer_path_page - length, info, birth, descriptor, owners);
    return length + snprintf(body + length, peer_path_page - length, "}");
}

unsigned path_failure(char *body, int error)
{
    const bool filesystem_access = error == ETIMEDOUT || error == directory_reply_too_large || error == directory_reply_slots_full;
    const char *code = strerrorname_np(filesystem_access ? EACCES : error);
    if (!code) code = "EIO";
    const char *message = error == ESTALE ? "Workspace root changed" :
        error == EROFS ? "Mount grant is read-only" :
        error == directory_reply_too_large ? "Peer filesystem reply exceeds its size limit" :
        error == directory_reply_slots_full ? "Peer filesystem reply slots are full" :
        error == ETIMEDOUT ? "Mount membership lease expired" : code;
    return snprintf(body, peer_path_page, "{\"error\":{\"code\":\"%s\",\"message\":\"%s\"}}", code, message);
}

/* The attributes are those of the descriptor opened, spelled as a path getattr spells them, so that an open that changed
 * nothing answers what a getattr of its path would have. */
unsigned path_opened(char *body, uint32_t handle, const struct path_result *result)
{
    unsigned length = snprintf(body, peer_path_page, "{\"result\":{\"handle\":\"%u\",\"writable\":%s,\"attr\":",
        handle, result->writable ? "true" : "false");
    length += record(body + length, peer_path_page - length, &result->attributes, result->birth, false, result->owners);
    return length + snprintf(body + length, peer_path_page - length, "}}");
}

static int path_stat(int root, const char *path, struct stat *info, uint64_t owners, uint64_t *birth)
{
    const int fd = path_openat(root, path, O_PATH | O_NOFOLLOW);
    if (fd < 0) return errno;
    const int status = fstat(fd, info);
    const int error = errno;
    if (!status) *birth = born(fd, owners);
    close(fd);
    return status ? error : 0;
}

/* Each of the last `count` components in turn, as that many getattrs would resolve them from the root. The walk stops at
 * the first name that does not resolve or that follows one that is not a directory; only the first such failure is an
 * error. */
static unsigned walk(int root, const struct path_command *command, char *body, uint64_t owners, int *error)
{
    char path[peer_path_max + 1];
    strcpy(path, command->path);
    const size_t size = strlen(path);
    size_t ends[peer_walk_names];
    unsigned count = 0;
    for (size_t at = size + 1; at-- > 0 && count < command->flags;) if (at == size || path[at] == '/') ends[count++] = at;
    unsigned length = snprintf(body, peer_path_page, "{\"result\":[");
    struct timespec limit = { 0 };
    for (unsigned walked = 0; walked < count; walked++) {
        const size_t end = ends[count - 1 - walked];
        const char saved = path[end];
        path[end] = 0;
        struct stat info;
        uint64_t birth = 0;
        const int failure = path_stat(root, path, &info, owners, &birth);
        path[end] = saved;
        if (failure) {
            if (!walked) *error = failure;
            break;
        }
        peer_owners_settle(owners, info.st_dev, info.st_ino, birth, &limit);
        if (walked) body[length++] = ',';
        length += record(body + length, peer_path_page - length, &info, birth, false, owners);
        if (!S_ISDIR(info.st_mode)) break;
    }
    return length + snprintf(body + length, peer_path_page - length, "]}");
}

static char *quote_name(char *dest, const unsigned char *name)
{
    static const char hex[] = "0123456789abcdef";
    for (; *name; name++) {
        unsigned byte = *name;
        if (byte < 32) {
            memcpy(dest, "\\u00", 4);
            dest += 4;
            *dest++ = hex[byte >> 4];
            *dest++ = hex[byte & 15];
        } else {
            if (byte == '"' || byte == '\\') *dest++ = '\\';
            *dest++ = byte;
        }
    }
    return dest;
}

static int directory(int root, const char *path, struct path_result *result)
{
    int fd = path_openat(root, path, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
    if (fd < 0) {
        int error = errno;
        if (error == ENOTDIR) {
            int path_fd = path_openat(root, path, O_PATH | O_NOFOLLOW);
            struct stat info;
            if (path_fd >= 0) {
                if (!fstat(path_fd, &info) && S_ISLNK(info.st_mode)) error = ELOOP;
                close(path_fd);
            }
        }
        return error;
    }
    DIR *entries = fdopendir(fd);
    if (!entries) {
        int error = errno;
        close(fd);
        return error;
    }
    int error = 0;
    char *text = malloc(bulk_bytes + 6 * 255 + 128);
    if (!text) { closedir(entries); return ENOMEM; }
    char *out = text + sprintf(text, "{\"result\":[");
    bool comma = false;
    for (;;) {
        errno = 0;
        const struct dirent *entry = readdir(entries);
        if (!entry) { error = errno; break; }
        const char *name = entry->d_name;
        const size_t bytes = strlen(name);
        if (bytes > 255 || !strcmp(name, ".") || !strcmp(name, "..") || !utf8((const unsigned char *)name, bytes)) continue;
        struct stat info;
        if (fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW)) continue;
        if (comma) *out++ = ',';
        comma = true;
        out += sprintf(out, "{\"name\":\"");
        out = quote_name(out, (const unsigned char *)name);
        out += sprintf(out, "\",\"type\":\"%s\",\"ino\":\"%llu\",\"dev\":\"%llu\"}", kind(&info),
            (unsigned long long)info.st_ino, (unsigned long long)info.st_dev);
        if ((size_t)(out - text) + 2 > bulk_bytes) { error = directory_reply_too_large; break; }
    }
    closedir(entries);
    if (error) { free(text); return error; }
    out += sprintf(out, "]}");
    result->directory = text;
    result->length = out - text;
    return 0;
}

int path_execute(const struct path_command *command, int root, int handle, uint32_t handle_id, uint64_t owner,
    bool writable, bool handle_writable, const char *root_path, dev_t device, ino_t inode, char *body, struct path_result *result)
{
    struct stat info;
    struct timespec limit = { 0 };
    if (command->operation == path_close) {
        if (handle >= 0) {
            close(handle);
        }
        result->length = sprintf(body, "{\"result\":null}");
        return 0;
    }
    if (command->operation == path_file_getattr) {
        if (fstat(handle, &info)) return errno;
        const uint64_t birth = born(handle, result->owners);
        peer_owners_settle(result->owners, info.st_dev, info.st_ino, birth, &limit);
        result->length = attributes(body, &info, birth, true, result->owners);
        return 0;
    }
    if (command->operation == path_lock || command->operation == path_get_lock) {
        if (command->operation == path_lock && !writable) return EROFS;
        if (handle < 0) return EBADF;
        if (fstat(handle, &info)) return errno;
        if (command->operation == path_lock) {
            const enum peer_locks_outcome status =
                peer_locks_apply(owner, handle_id, info.st_dev, info.st_ino, &command->lock);
            if (status == peer_locks_no_memory) return ENOMEM;
            result->length = sprintf(body, "{\"result\":{\"status\":%d}}", (int)status);
        } else {
            struct lock_answer answer;
            peer_locks_query(owner, info.st_dev, info.st_ino, &command->lock, &answer);
            result->length = sprintf(body, "{\"result\":{\"type\":%u,\"start\":%llu,\"length\":%llu,\"procId\":%u,\"clientId\":\"\"}}",
                answer.type, (unsigned long long)answer.start, (unsigned long long)answer.length, answer.proc_id);
        }
        return 0;
    }
    if (command->operation == path_claim_mapping) {
        if (!writable) return EROFS;
        if (handle < 0 || !handle_writable) return EBADF;
        if (fstat(handle, &info)) return errno;
        const enum peer_locks_outcome status =
            peer_locks_claim_mapping(owner, handle_id, info.st_dev, info.st_ino, command->cache);
        if (status == peer_locks_no_memory) return ENOMEM;
        result->claimed = status == peer_locks_granted;
        result->length = sprintf(body, "{\"result\":{\"status\":%d}}", (int)status);
        return 0;
    }
    if (lstat(root_path, &info)) return errno;
    if (info.st_dev != device || info.st_ino != inode) return ESTALE;
    if (command->operation == path_readdir) return directory(root, command->path, result);
    if (command->operation == path_getattr) {
        uint64_t birth = 0;
        const int error = path_stat(root, command->path, &info, result->owners, &birth);
        if (error) return error;
        peer_owners_settle(result->owners, info.st_dev, info.st_ino, birth, &limit);
        result->length = attributes(body, &info, birth, false, result->owners);
        return 0;
    }
    if (command->operation == path_walk) {
        int error = 0;
        result->length = walk(root, command, body, result->owners, &error);
        return error;
    }
    const unsigned flags = command->flags;
    if (!writable && (flags & 14)) return EROFS;
    const unsigned access = flags & 2 ? flags & 1 ? O_RDWR : O_WRONLY : O_RDONLY;
    const int fd = path_openat(root, command->path, access | O_NOFOLLOW | O_NONBLOCK | (flags & 4 ? O_TRUNC : 0) | (flags & 8 ? O_APPEND : 0));
    if (fd < 0) return errno;
    int error = 0;
    if (fstat(fd, &info)) error = errno;
    else if (!S_ISREG(info.st_mode)) error = S_ISDIR(info.st_mode) ? EISDIR : EPERM;
    if (error) { close(fd); return error; }
    result->attributes = info;
    result->birth = born(fd, result->owners);
    peer_owners_settle(result->owners, info.st_dev, info.st_ino, result->birth, &limit);
    result->opened = fd;
    result->writable = flags & 2;
    result->append = (flags & 8) != 0;
    return 0;
}
