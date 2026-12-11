#include "locks.h"
#include <pthread.h>
#include <stdlib.h>

struct record {
    struct record *next;
    uint64_t owner;
    dev_t device;
    ino_t inode;
    uint64_t start;
    uint64_t end;
    uint32_t handle_id;
    uint32_t proc_id;
    uint8_t type;
};

static pthread_mutex_t lock_mutex = PTHREAD_MUTEX_INITIALIZER;
static struct record *records;
static uint64_t next_owner;

static uint64_t range_end(const struct path_lock *request)
{
    return request->length == 0 ? UINT64_MAX : request->start + request->length - 1;
}

static bool matches(const struct record *record, dev_t device, ino_t inode, const struct path_lock *request)
{
    return record->device == device && record->inode == inode &&
        record->start <= range_end(request) && request->start <= record->end;
}

static bool conflicts(const struct record *record, uint64_t owner, dev_t device, ino_t inode, const struct path_lock *request)
{
    return matches(record, device, inode, request) &&
        (record->owner != owner || record->proc_id != request->proc_id) &&
        (record->type == 1 || request->type == 1);
}

uint64_t peer_locks_new_owner(void)
{
    pthread_mutex_lock(&lock_mutex);
    uint64_t owner = ++next_owner;
    pthread_mutex_unlock(&lock_mutex);
    return owner;
}

int peer_locks_apply(uint64_t owner, uint32_t handle_id, dev_t device, ino_t inode, const struct path_lock *request)
{
    pthread_mutex_lock(&lock_mutex);
    if (request->type != 2) {
        for (const struct record *record = records; record; record = record->next) {
            if (conflicts(record, owner, device, inode, request)) {
                pthread_mutex_unlock(&lock_mutex);
                return 1;
            }
        }
    }

    struct record *added = NULL;
    if (request->type != 2) {
        added = malloc(sizeof(*added));
        if (!added) {
            pthread_mutex_unlock(&lock_mutex);
            return 2;
        }
    }
    const uint64_t end = range_end(request);
    struct record **slot = &records;
    while (*slot) {
        struct record *record = *slot;
        if (record->owner != owner || record->proc_id != request->proc_id || !matches(record, device, inode, request)) {
            slot = &record->next;
            continue;
        }
        if (record->start < request->start && record->end > end) {
            // The owner's intervals are disjoint, so splitting is the only edit that needs another record.
            struct record *right = malloc(sizeof(*right));
            if (!right) {
                free(added);
                pthread_mutex_unlock(&lock_mutex);
                return 2;
            }
            *right = *record;
            right->start = end + 1;
            record->next = right;
            record->end = request->start - 1;
            break;
        }
        if (record->start < request->start) {
            record->end = request->start - 1;
            slot = &record->next;
        } else if (record->end > end) {
            record->start = end + 1;
            slot = &record->next;
        } else {
            *slot = record->next;
            free(record);
        }
    }
    if (added) {
        *added = (struct record){ .next = records, .owner = owner, .device = device, .inode = inode,
            .start = request->start, .end = end, .handle_id = handle_id, .proc_id = request->proc_id, .type = request->type };
        records = added;
    }
    pthread_mutex_unlock(&lock_mutex);
    return 0;
}

void peer_locks_query(uint64_t owner, dev_t device, ino_t inode, const struct path_lock *request, struct lock_answer *answer)
{
    *answer = (struct lock_answer){ .type = 2, .start = request->start, .length = request->length, .proc_id = request->proc_id };
    pthread_mutex_lock(&lock_mutex);
    for (const struct record *record = records; record; record = record->next) {
        if (!conflicts(record, owner, device, inode, request)) continue;
        *answer = (struct lock_answer){ .type = record->type, .start = record->start,
            .length = record->end == UINT64_MAX ? 0 : record->end - record->start + 1, .proc_id = record->proc_id };
        break;
    }
    pthread_mutex_unlock(&lock_mutex);
}

void peer_locks_release_handle(uint64_t owner, uint32_t handle_id)
{
    pthread_mutex_lock(&lock_mutex);
    struct record **slot = &records;
    while (*slot) {
        struct record *record = *slot;
        if (record->owner == owner && (!handle_id || record->handle_id == handle_id)) {
            *slot = record->next;
            free(record);
        } else {
            slot = &record->next;
        }
    }
    pthread_mutex_unlock(&lock_mutex);
}
