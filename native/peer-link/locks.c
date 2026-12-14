#define _GNU_SOURCE
#include "locks.h"
#include <pthread.h>
#include <search.h>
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

struct claim {
    dev_t device;
    ino_t inode;
    uint64_t owner;
    uint32_t cache;
    size_t holders;
};

struct claim_holder {
    uint64_t owner;
    uint32_t handle_id;
    struct claim *claim;
};

static pthread_mutex_t lock_mutex = PTHREAD_MUTEX_INITIALIZER;
static struct record *records;
static void *claims_by_file;
static void *claims_by_handle;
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

enum peer_locks_outcome peer_locks_apply(uint64_t owner, uint32_t handle_id, dev_t device, ino_t inode,
    const struct path_lock *request)
{
    pthread_mutex_lock(&lock_mutex);
    if (request->type != 2) {
        for (const struct record *record = records; record; record = record->next) {
            if (conflicts(record, owner, device, inode, request)) {
                pthread_mutex_unlock(&lock_mutex);
                return peer_locks_conflict;
            }
        }
    }

    struct record *added = NULL;
    if (request->type != 2) {
        added = malloc(sizeof(*added));
        if (!added) {
            pthread_mutex_unlock(&lock_mutex);
            return peer_locks_no_memory;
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
                return peer_locks_no_memory;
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
    return peer_locks_granted;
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

static int compare_files(const void *left, const void *right)
{
    const struct claim *a = left, *b = right;
    if (a->device != b->device) return a->device < b->device ? -1 : 1;
    return (a->inode > b->inode) - (a->inode < b->inode);
}

static int compare_holders(const void *left, const void *right)
{
    const struct claim_holder *a = left, *b = right;
    if (a->owner != b->owner) return a->owner < b->owner ? -1 : 1;
    return (a->handle_id > b->handle_id) - (a->handle_id < b->handle_id);
}

static void delete_claim(struct claim *claim)
{
    tdelete(claim, &claims_by_file, compare_files);
    free(claim);
}

static enum peer_locks_outcome claim_mapping(struct claim key, struct claim_holder holder)
{
    struct claim_holder **held = tfind(&holder, &claims_by_handle, compare_holders);
    if (held) {
        const struct claim *claim = (*held)->claim;
        return compare_files(&key, claim) == 0 && claim->cache == key.cache ? peer_locks_granted : peer_locks_conflict;
    }
    struct claim **found = tfind(&key, &claims_by_file, compare_files);
    struct claim *claim;
    if (found) {
        claim = *found;
        if (claim->owner != key.owner || claim->cache != key.cache) return peer_locks_conflict;
    } else {
        claim = malloc(sizeof(*claim));
        if (!claim) return peer_locks_no_memory;
        *claim = key;
        if (!tsearch(claim, &claims_by_file, compare_files)) {
            free(claim);
            return peer_locks_no_memory;
        }
    }
    struct claim_holder *added = malloc(sizeof(*added));
    if (added) {
        *added = holder;
        added->claim = claim;
        if (tsearch(added, &claims_by_handle, compare_holders)) {
            claim->holders++;
            return peer_locks_granted;
        }
        free(added);
    }
    if (!claim->holders) delete_claim(claim);
    return peer_locks_no_memory;
}

enum peer_locks_outcome peer_locks_claim_mapping(uint64_t owner, uint32_t handle_id, dev_t device, ino_t inode,
    uint32_t cache)
{
    pthread_mutex_lock(&lock_mutex);
    const enum peer_locks_outcome outcome = claim_mapping(
        (struct claim){ .device = device, .inode = inode, .owner = owner, .cache = cache },
        (struct claim_holder){ .owner = owner, .handle_id = handle_id });
    pthread_mutex_unlock(&lock_mutex);
    return outcome;
}

static void release_mapping(uint64_t owner, uint32_t handle_id)
{
    const struct claim_holder key = { .owner = owner, .handle_id = handle_id };
    struct claim_holder **found = tfind(&key, &claims_by_handle, compare_holders);
    if (!found) return;
    struct claim_holder *holder = *found;
    struct claim *claim = holder->claim;
    tdelete(&key, &claims_by_handle, compare_holders);
    free(holder);
    if (--claim->holders == 0) delete_claim(claim);
}

static void release_ranges(uint64_t owner, uint32_t handle_id, bool whole_mount)
{
    struct record **slot = &records;
    while (*slot) {
        struct record *record = *slot;
        if (record->owner == owner && (whole_mount || record->handle_id == handle_id)) {
            *slot = record->next;
            free(record);
        } else {
            slot = &record->next;
        }
    }
}

void peer_locks_release_handle(uint64_t owner, uint32_t handle_id)
{
    pthread_mutex_lock(&lock_mutex);
    release_mapping(owner, handle_id);
    release_ranges(owner, handle_id, false);
    pthread_mutex_unlock(&lock_mutex);
}

void peer_locks_release_mount_ranges(uint64_t owner)
{
    pthread_mutex_lock(&lock_mutex);
    release_ranges(owner, 0, true);
    pthread_mutex_unlock(&lock_mutex);
}
