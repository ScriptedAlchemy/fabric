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
    if (size < 2 || size > peer_path_max + 2 || bytes[0] < path_getattr || bytes[0] > path_readdir) return EINVAL;
    command->operation = bytes[0];
    command->flags = bytes[1];
    if (command->operation != path_open && command->flags) return EINVAL;
    if (command->operation == path_file_getattr || command->operation == path_close) {
        if (size != 6) return EINVAL;
        memcpy(&command->handle, bytes + 2, sizeof(command->handle));
        return command->handle ? 0 : EINVAL;
    }
    if (command->operation == path_open &&
        (command->flags > 15 || !(command->flags & 3) || ((command->flags & 4) && !(command->flags & 2)))) return EINVAL;
    if (size < 3 || bytes[2] != '/' || memchr(bytes + 2, 0, size - 2) || !utf8(bytes + 2, size - 2)) return EINVAL;
    if (size == 3) {
        if (command->operation == path_open) return EBUSY;
        strcpy(command->path, ".");
        return 0;
    }
    const unsigned char *part = bytes + 3;
    const unsigned char *end = bytes + size;
    for (;;) {
        const unsigned char *slash = memchr(part, '/', end - part);
        const size_t count = (slash ? slash : end) - part;
        if (!count || count > 255 || (count == 1 && *part == '.') || (count == 2 && !memcmp(part, "..", 2))) return EINVAL;
        if (!slash) break;
        part = slash + 1;
    }
    memcpy(command->path, bytes + 3, size - 3);
    command->path[size - 3] = 0;
    return 0;
}

int path_openat(int root, const char *path, uint64_t flags)
{
    struct open_how how = { .flags = flags | O_CLOEXEC, .resolve = RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS };
    return syscall(SYS_openat2, root, path, &how, sizeof(how));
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

static unsigned attributes(char *body, const struct stat *info, bool descriptor)
{
    unsigned length = snprintf(body, peer_path_page, "{\"result\":{\"type\":\"%s\",\"mode\":%u,\"size\":\"%lld\","
        "\"dev\":\"%llu\",\"ino\":\"%llu\",\"nlink\":\"%llu\",\"atimeMs\":\"%.17g\",\"mtimeMs\":\"%.17g\",\"ctimeMs\":\"%.17g\"",
        kind(info), info->st_mode & 07777, (long long)info->st_size, (unsigned long long)info->st_dev,
        (unsigned long long)info->st_ino, (unsigned long long)info->st_nlink,
        milliseconds(info->st_atim, descriptor), milliseconds(info->st_mtim, descriptor), milliseconds(info->st_ctim, descriptor));
    // Like nodeFs, omit host ownership for both path and descriptor attributes. The guest filesystem
    // adapter supplies its default owner; exposing host IDs only after open changes stat into fstat.
    return length + snprintf(body + length, peer_path_page - length, "}}");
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

unsigned path_opened(char *body, uint32_t handle, bool writable)
{
    return snprintf(body, peer_path_page, "{\"result\":{\"handle\":\"%u\",\"writable\":%s}}", handle, writable ? "true" : "false");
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

int path_execute(const struct path_command *command, int root, int handle, bool writable,
    const char *root_path, dev_t device, ino_t inode, char *body, struct path_result *result)
{
    struct stat info;
    if (command->operation == path_close) {
        if (handle >= 0) close(handle);
        result->length = sprintf(body, "{\"result\":null}");
        return 0;
    }
    if (command->operation == path_file_getattr) {
        if (fstat(handle, &info)) return errno;
        result->length = attributes(body, &info, true);
        return 0;
    }
    if (lstat(root_path, &info)) return errno;
    if (info.st_dev != device || info.st_ino != inode) return ESTALE;
    if (command->operation == path_readdir) return directory(root, command->path, result);
    if (command->operation == path_getattr) {
        const int fd = path_openat(root, command->path, O_PATH | O_NOFOLLOW);
        if (fd < 0) return errno;
        const int status = fstat(fd, &info);
        const int error = errno;
        close(fd);
        if (status) return error;
        result->length = attributes(body, &info, false);
        return 0;
    }
    const unsigned flags = command->flags;
    if (!writable && (flags & 14)) return EROFS;
    const unsigned access = flags & 2 ? flags & 1 ? O_RDWR : O_WRONLY : O_RDONLY;
    const int fd = path_openat(root, command->path, access | O_NOFOLLOW | O_NONBLOCK | (flags & 4 ? O_TRUNC : 0));
    if (fd < 0) return errno;
    int error = 0;
    if (fstat(fd, &info)) error = errno;
    else if (!S_ISREG(info.st_mode)) error = S_ISDIR(info.st_mode) ? EISDIR : EPERM;
    if (error) { close(fd); return error; }
    result->opened = fd;
    result->writable = flags & 2;
    return 0;
}
