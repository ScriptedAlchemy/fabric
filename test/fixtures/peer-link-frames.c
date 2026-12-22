#include "../../native/peer-link/engine.c"
#include <assert.h>
#include <stdlib.h>

static void check_frame(enum lane_class index, bool corrupt_body, bool corrupt_header, bool accepted)
{
    struct engine engine = { 0 };
    struct lane *lane = &engine.lanes[index];
    uint32_t size = index == lane_small ? 4096 : bulk_bytes;
    struct frame *frame = calloc(1, sizeof(*frame) + size);
    assert(frame);
    *frame = (struct frame){
        .seq = 1, .id = 1, .scope = 5, .handle = 7, .length = size, .requested = size,
        .op = op_read, .direction = reply,
    };
    memset(frame + 1, 0x53, size);
    lane->capacity = index == lane_small ? small_bytes : bulk_bytes;
    lane->receive[0].message = frame;
    lane->pending[0] = (struct pending){ .id = frame->id, .call = *frame };
    lane->cipher = EVP_CIPHER_CTX_new();
    assert(lane->cipher);
    memset(engine.key, 0x65, sizeof(engine.key));
    assert(tag(&engine, index, true, frame, frame->tag));
    if (corrupt_body) ((uint8_t *)(frame + 1))[0] ^= 1;
    if (corrupt_header) frame->service_ns ^= 1;
    assert(receive_frame(&engine, index, 0, sizeof(*frame) + size) == accepted);
    assert(lane->pending[0].received == accepted);
    EVP_CIPHER_CTX_free(lane->cipher);
    free(frame);
}

static void check_headers(const char *path)
{
    FILE *input = fopen(path, "r");
    assert(input);
    char name[32], hex[2 * sizeof(struct frame) + 1];
    unsigned count = 0;
    while (fscanf(input, "%31s %176s", name, hex) == 2) {
        struct frame frame = { 0 };
        size_t length = strlen(hex) / 2;
        for (size_t i = 0; i < length; i++) {
            unsigned byte;
            assert(sscanf(hex + 2 * i, "%2x", &byte) == 1);
            ((uint8_t *)&frame)[i] = byte;
        }
        bool valid = length == sizeof(frame) && valid_frame_header(&frame);
        const bool path = !strcmp(name, "valid_path");
        const bool page_release = !strcmp(name, "valid_page_release");
        assert(valid == (path || page_release || !strcmp(name, "valid")));
        if (page_release) {
            assert(frame.seq == 0x0102030405060708 && frame.id == frame.seq);
            assert(frame.scope == 0x82345678 && frame.handle == 0x11223344);
            assert(frame.op == op_filesystem_page_release && frame.direction == call);
            assert(!frame.offset && !frame.requested && !frame.length);
        } else if (valid) {
            assert(frame.seq == 0x0102030405060708 && frame.id == 0x1122334455667788);
            assert(frame.offset == 0x0102131425263738 && frame.service_ns == 11 && frame.read_ns == 22 && frame.verify_ns == 33);
            assert(frame.scope == 0x82345678 && frame.handle == 0x11223344 && frame.length == 4096 && frame.requested == 8192);
            assert(!frame.error && frame.op == (path ? op_path : op_read) && frame.direction == reply);
            for (unsigned i = 0; i < sizeof(frame.tag); i++) assert(frame.tag[i] == i);
        }
        count++;
    }
    assert(count == 10);
    fclose(input);
}

int __real_pthread_cond_clockwait(pthread_cond_t *condition, pthread_mutex_t *mutex, clockid_t clock, const struct timespec *limit);

/* A creation that never ends: each wait times out at once, and `stalled_limit` keeps the first one's limit. */
static bool stalled;
static unsigned stalled_waits;
static struct timespec stalled_limit;

int __wrap_pthread_cond_clockwait(pthread_cond_t *condition, pthread_mutex_t *mutex, clockid_t clock, const struct timespec *limit)
{
    if (!stalled) return __real_pthread_cond_clockwait(condition, mutex, clock, limit);
    if (!stalled_waits++) stalled_limit = *limit;
    assert(limit->tv_sec == stalled_limit.tv_sec && limit->tv_nsec == stalled_limit.tv_nsec);
    return ETIMEDOUT;
}

struct late_creation { uint64_t table, creation; dev_t device; ino_t inode; uint64_t birth; bool recorded; };

/* End a creation once the lookup has had time to answer without waiting. */
static void *end_creation(void *opaque)
{
    const struct late_creation *late = opaque;
    usleep(50000);
    if (late->recorded) assert(peer_owners_set(late->table, late->device, late->inode, late->birth, (struct file_owner){ 7, 8 }));
    peer_owners_end(late->table, late->creation);
    return NULL;
}

static void check_owners(void)
{
    char root[] = "owners-XXXXXX", body[peer_path_page], file[64];
    assert(mkdtemp(root));
    snprintf(file, sizeof(file), "%s/file", root);
    int fd = open(file, O_CREAT | O_RDWR, 0600), directory = open(root, O_PATH | O_DIRECTORY);
    struct stat info, parent;
    assert(fd >= 0 && directory >= 0 && !fstat(fd, &info) && !fstat(directory, &parent));
    const uint64_t table = peer_owners_new(), other = peer_owners_new();
    assert(table && other && table != other);
    struct path_command commands[] = {
        { .operation = path_getattr, .path = "file" }, { .operation = path_file_getattr, .handle = 1 },
        { .operation = path_walk, .flags = 1, .path = "file" }, { .operation = path_open, .flags = 1, .path = "file" },
    };
    const char *expected[] = { NULL, "\"uid\":1000,\"gid\":1001,", "\"uid\":0,\"gid\":4294967295,", "\"uid\":1000,\"gid\":1001,",
        "\"uid\":1000,\"gid\":1001," };
    struct statx created;
    assert(!statx(fd, "", AT_EMPTY_PATH, STATX_BTIME, &created));
    const bool dated = created.stx_mask & STATX_BTIME;
    for (unsigned state = 0; state < (dated ? 5 : 4); state++) {
        if (state == 1) peer_owners_default(table, (struct file_owner){ 1000, 1001 });
        if (state == 2) {
            assert(peer_owners_set(table, info.st_dev, info.st_ino, 0, (struct file_owner){ 5, 5 }));
            assert(peer_owners_set(table, info.st_dev, info.st_ino, UINT64_MAX, (struct file_owner){ 0, UINT32_MAX }));
        }
        if (state == 3) peer_owners_remove(table, info.st_dev, info.st_ino);
        /* The inode number of a file that is gone, used again by this one. */
        if (state == 4) assert(peer_owners_set(table, info.st_dev, info.st_ino, 1, (struct file_owner){ 5, 5 }));
        for (unsigned i = 0; i < sizeof(commands) / sizeof(commands[0]); i++) {
            struct path_result result = { .opened = -1, .owners = table };
            assert(!path_execute(&commands[i], directory, fd, 1, 1, true, true, root, parent.st_dev, parent.st_ino, body, &result));
            if (result.opened >= 0) {
                path_opened(body, 2, &result);
                close(result.opened);
            }
            assert(expected[state] ? strstr(body, expected[state]) != NULL : strstr(body, "\"uid\"") == NULL);
        }
        struct file_owner owner;
        assert(!peer_owners_find(other, info.st_dev, info.st_ino, 0, &owner));
        assert(!peer_owners_find(0, info.st_dev, info.st_ino, 0, &owner));
    }
    /* Every lookup waits for a creation that could have made the file, and shows its creator only if it did. */
    const uint64_t birth = dated ? (uint64_t)created.stx_btime.tv_sec * 1000000000 + created.stx_btime.tv_nsec : 0;
    for (unsigned i = 0; i < 2 * sizeof(commands) / sizeof(commands[0]); i++) {
        peer_owners_remove(table, info.st_dev, info.st_ino);
        /* Only without a birth time could this later one matter. */
        const uint64_t later = dated ? peer_owners_begin(table, birth + 1) : 0;
        struct late_creation late = { table, peer_owners_begin(table, birth), info.st_dev, info.st_ino, birth, i % 2 };
        pthread_t thread;
        assert(late.creation && !pthread_create(&thread, NULL, end_creation, &late));
        struct path_result result = { .opened = -1, .owners = table };
        assert(!path_execute(&commands[i / 2], directory, fd, 1, 1, true, true, root, parent.st_dev, parent.st_ino, body, &result));
        if (result.opened >= 0) {
            path_opened(body, 2, &result);
            close(result.opened);
        }
        assert(strstr(body, late.recorded ? "\"uid\":7,\"gid\":8," : "\"uid\":1000,\"gid\":1001,"));
        pthread_join(thread, NULL);
        peer_owners_end(table, later);
    }
    /* All names of one walk share one limit. */
    char nested[96];
    snprintf(nested, sizeof(nested), "%s/a", root);
    assert(!mkdir(nested, 0700));
    snprintf(nested, sizeof(nested), "%s/a/b", root);
    assert(!mkdir(nested, 0700));
    const uint64_t stuck = peer_owners_begin(table, 0);
    const struct path_command walk = { .operation = path_walk, .flags = 2, .path = "a/b" };
    struct path_result walked = { .opened = -1, .owners = table };
    stalled = true;
    assert(stuck && !path_execute(&walk, directory, -1, 0, 1, true, true, root, parent.st_dev, parent.st_ino, body, &walked));
    stalled = false;
    assert(stalled_waits == 2 && strstr(body, "\"uid\":1000,\"gid\":1001,"));
    peer_owners_end(table, stuck);
    rmdir(nested);
    snprintf(nested, sizeof(nested), "%s/a", root);
    rmdir(nested);
    assert(peer_owners_begin(table, 0) && peer_owners_begin(table, 0));
    assert(peer_owners_set(table, info.st_dev, info.st_ino, 0, (struct file_owner){ 0, 0 }));
    struct timespec limit = { 0 };
    peer_owners_settle(table, info.st_dev, info.st_ino, birth, &limit);
    peer_owners_release(table);
    struct file_owner owner;
    assert(!peer_owners_find(table, info.st_dev, info.st_ino, 0, &owner));
    peer_owners_release(other);
    close(fd);
    close(directory);
    unlink(file);
    rmdir(root);
}

int main(int argc, char **argv)
{
    assert(argc == 2);
    check_headers(argv[1]);
    check_owners();
    check_frame(lane_small, false, false, true);
    check_frame(lane_small, true, false, false);
    check_frame(lane_bulk, false, false, true);
    check_frame(lane_bulk, false, true, false);
    check_frame(lane_bulk, true, false, true);
}
