#define _GNU_SOURCE
#include "owners.h"
#include <pthread.h>
#include <search.h>
#include <stdlib.h>

struct record {
    dev_t device;
    ino_t inode;
    uint64_t birth;
    struct file_owner owner;
};

struct creation {
    struct creation *next;
    uint64_t id, since;
};

struct table {
    struct table *next;
    uint64_t id;
    void *records;
    struct creation *creations;
    struct file_owner fallback;
    bool has_fallback;
};

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static struct table *tables;
static uint64_t next_table, next_creation;
/* A creation ended, or its table went. */
static pthread_cond_t ended = PTHREAD_COND_INITIALIZER;

static int by_file(const void *left, const void *right)
{
    const struct record *a = left, *b = right;
    if (a->device != b->device) return a->device < b->device ? -1 : 1;
    return a->inode < b->inode ? -1 : a->inode > b->inode;
}

static struct table *find_table(uint64_t id)
{
    struct table *table = tables;
    while (table && table->id != id) table = table->next;
    return table;
}

static bool applies(const struct record *record, uint64_t birth)
{
    return !(birth && record->birth && birth > record->birth);
}

/* Call with the mutex held. The record of this file, or NULL. */
static const struct record *recorded(const struct table *table, dev_t device, ino_t inode, uint64_t birth)
{
    const struct record key = { .device = device, .inode = inode };
    struct record *const *entry = tfind(&key, &table->records, by_file);
    return entry && applies(*entry, birth) ? *entry : NULL;
}

uint64_t peer_owners_new(void)
{
    struct table *table = calloc(1, sizeof(*table));
    if (!table) return 0;
    pthread_mutex_lock(&mutex);
    const uint64_t id = table->id = ++next_table;
    table->next = tables;
    tables = table;
    pthread_mutex_unlock(&mutex);
    return id;
}

bool peer_owners_find(uint64_t id, dev_t device, ino_t inode, uint64_t birth, struct file_owner *owner)
{
    if (!id) return false;
    bool found = false;
    pthread_mutex_lock(&mutex);
    const struct table *table = find_table(id);
    if (table) {
        const struct record *record = recorded(table, device, inode, birth);
        found = record || table->has_fallback;
        if (found) *owner = record ? record->owner : table->fallback;
    }
    pthread_mutex_unlock(&mutex);
    return found;
}

void peer_owners_default(uint64_t id, struct file_owner owner)
{
    pthread_mutex_lock(&mutex);
    struct table *table = find_table(id);
    if (table) {
        table->fallback = owner;
        table->has_fallback = true;
    }
    pthread_mutex_unlock(&mutex);
}

bool peer_owners_set(uint64_t id, dev_t device, ino_t inode, uint64_t birth, struct file_owner owner)
{
    struct record *added = malloc(sizeof(*added));
    if (!added) return false;
    *added = (struct record){ .device = device, .inode = inode, .birth = birth, .owner = owner };
    bool stored = true;
    pthread_mutex_lock(&mutex);
    struct table *table = find_table(id);
    if (table) {
        struct record **entry = tsearch(added, &table->records, by_file);
        stored = entry != NULL;
        if (entry && *entry == added) added = NULL;
        else if (entry) {
            (*entry)->birth = birth;
            (*entry)->owner = owner;
        }
    }
    pthread_mutex_unlock(&mutex);
    free(added);
    return stored;
}

void peer_owners_remove(uint64_t id, dev_t device, ino_t inode)
{
    pthread_mutex_lock(&mutex);
    struct table *table = find_table(id);
    struct record *removed = NULL;
    if (table) {
        const struct record key = { .device = device, .inode = inode };
        struct record **entry = tfind(&key, &table->records, by_file);
        if (entry) {
            removed = *entry;
            tdelete(&key, &table->records, by_file);
        }
    }
    pthread_mutex_unlock(&mutex);
    free(removed);
}

uint64_t peer_owners_begin(uint64_t id, uint64_t since)
{
    struct creation *creation = malloc(sizeof(*creation));
    if (!creation) return 0;
    pthread_mutex_lock(&mutex);
    struct table *table = find_table(id);
    const uint64_t begun = ++next_creation;
    *creation = (struct creation){ .id = begun, .since = since, .next = table ? table->creations : NULL };
    if (table) table->creations = creation;
    pthread_mutex_unlock(&mutex);
    if (!table) free(creation);
    return begun;
}

void peer_owners_end(uint64_t id, uint64_t creation)
{
    pthread_mutex_lock(&mutex);
    struct table *table = find_table(id);
    struct creation *done = NULL;
    if (table) {
        struct creation **slot = &table->creations;
        while (*slot && (*slot)->id != creation) slot = &(*slot)->next;
        if ((done = *slot)) *slot = done->next;
    }
    pthread_cond_broadcast(&ended);
    pthread_mutex_unlock(&mutex);
    free(done);
}

void peer_owners_settle(uint64_t id, dev_t device, ino_t inode, uint64_t birth, struct timespec *limit)
{
    if (!id) return;
    pthread_mutex_lock(&mutex);
    /* Later creations cannot have made this file. */
    const uint64_t last = next_creation;
    for (int error = 0; !error;) {
        const struct table *table = find_table(id);
        const struct creation *creation = table ? table->creations : NULL;
        while (creation && (creation->id > last || (birth && birth < creation->since))) creation = creation->next;
        if (!creation || recorded(table, device, inode, birth)) break;
        if (!limit->tv_sec) {
            clock_gettime(CLOCK_MONOTONIC, limit);
            limit->tv_sec++;
        }
        error = pthread_cond_clockwait(&ended, &mutex, CLOCK_MONOTONIC, limit);
    }
    pthread_mutex_unlock(&mutex);
}

void peer_owners_release(uint64_t id)
{
    pthread_mutex_lock(&mutex);
    struct table **slot = &tables;
    while (*slot && (*slot)->id != id) slot = &(*slot)->next;
    struct table *table = *slot;
    if (table) *slot = table->next;
    pthread_cond_broadcast(&ended);
    pthread_mutex_unlock(&mutex);
    if (!table) return;
    while (table->creations) {
        struct creation *next = table->creations->next;
        free(table->creations);
        table->creations = next;
    }
    tdestroy(table->records, free);
    free(table);
}
