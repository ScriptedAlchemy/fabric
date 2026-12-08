#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

static void release(napi_env env, void *data, void *hint)
{
    (void)env;
    munmap(data, (uintptr_t)hint);
}

static napi_value allocate(napi_env env, napi_callback_info info)
{
    napi_value arg, result, fd_value, bytes;
    size_t argc = 1;
    uint32_t size;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_uint32(env, arg, &size) != napi_ok || !size || size > (4U << 20)) {
        napi_throw_range_error(env, NULL, "Invalid channel mapping size");
        return NULL;
    }
    int fd = memfd_create("fabric-rdma", MFD_CLOEXEC | MFD_ALLOW_SEALING);
    if (fd < 0) goto failed;
    if (ftruncate(fd, size) || fcntl(fd, F_ADD_SEALS, F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL) < 0) goto close_fd;
    void *mapping = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (mapping == MAP_FAILED) goto close_fd;
    if (napi_create_external_arraybuffer(env, mapping, size, release, (void *)(uintptr_t)size, &bytes) != napi_ok) {
        munmap(mapping, size);
        goto napi_failed;
    }
    if (napi_create_object(env, &result) != napi_ok ||
        napi_create_int32(env, fd, &fd_value) != napi_ok ||
        napi_set_named_property(env, result, "fd", fd_value) != napi_ok ||
        napi_set_named_property(env, result, "bytes", bytes) != napi_ok) goto napi_failed;
    return result;

napi_failed:
    errno = ENOMEM;
close_fd:;
    int error = errno;
    close(fd);
    errno = error;
failed:
    napi_throw_error(env, NULL, strerror(errno));
    return NULL;
}

NAPI_MODULE_INIT()
{
    (void)exports;
    napi_value callback;
    if (napi_create_function(env, "allocate", NAPI_AUTO_LENGTH, allocate, NULL, &callback) != napi_ok) return NULL;
    return callback;
}
