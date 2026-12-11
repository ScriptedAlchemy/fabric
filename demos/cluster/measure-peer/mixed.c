#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#include <fcntl.h>

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static int cmp_u64(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return (x > y) - (x < y);
}

typedef struct {
    uint64_t *values;
    size_t count, capacity;
} samples;

static void add_sample(samples *s, uint64_t value) {
    if (s->count == s->capacity) {
        s->capacity = s->capacity ? s->capacity * 2 : 4096;
        s->values = realloc(s->values, s->capacity * sizeof(uint64_t));
        if (!s->values) { perror("realloc"); exit(2); }
    }
    s->values[s->count++] = value;
}

static uint64_t percentile(const samples *s, double p) {
    if (!s->count) return 0;
    uint64_t *copy = malloc(s->count * sizeof(uint64_t));
    if (!copy) { perror("malloc"); exit(2); }
    memcpy(copy, s->values, s->count * sizeof(uint64_t));
    qsort(copy, s->count, sizeof(uint64_t), cmp_u64);
    size_t index = (size_t)(p * (double)(s->count - 1));
    uint64_t value = copy[index];
    free(copy);
    return value;
}

typedef struct {
    int id;
    int file_count;
    int ops;
    size_t chunk;
    off_t file_size;
    atomic_int *stop;
    struct timespec deadline;
    samples latency;
} cold_job;

static void *cold_reader(void *arg) {
    cold_job *job = arg;
    char path[256];
    snprintf(path, sizeof(path), "/work/cold-%d.bin", job->id % job->file_count);
    int fd = open(path, O_RDONLY);
    if (fd < 0) { fprintf(stderr, "open %s: %s\n", path, strerror(errno)); exit(2); }
    unsigned char *buffer = aligned_alloc(4096, job->chunk);
    if (!buffer) { perror("aligned_alloc"); exit(2); }
    for (int i = 0; i < job->ops && !atomic_load(job->stop); i++) {
        struct timespec now; clock_gettime(CLOCK_MONOTONIC, &now);
        if (now.tv_sec > job->deadline.tv_sec || (now.tv_sec == job->deadline.tv_sec && now.tv_nsec >= job->deadline.tv_nsec)) break;
        uint64_t max_offset = (uint64_t)job->file_size - (uint64_t)job->chunk;
        uint64_t random_offset = ((uint64_t)(job->id + 1) * 0x9e3779b97f4a7c15ULL + (uint64_t)i * 0xbf58476d1ce4e5b9ULL) % (max_offset + 1);
        random_offset &= ~UINT64_C(4095);
        off_t offset = (off_t)random_offset;
        uint64_t start = now_ns();
        ssize_t n = pread(fd, buffer, job->chunk, offset);
        if (n != (ssize_t)job->chunk) {
            fprintf(stderr, "pread read n=%zd offset=%lld chunk=%zu: %s\n", n, (long long)offset, job->chunk, strerror(errno));
            exit(2);
        }
        add_sample(&job->latency, now_ns() - start);
    }
    free(buffer);
    close(fd);
    return NULL;
}

static void *cold_writer(void *arg) {
    cold_job *job = arg;
    char path[256];
    snprintf(path, sizeof(path), "/work/write/run-%d-%d.bin", getpid(), job->id);
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0) { fprintf(stderr, "create %s: %s\n", path, strerror(errno)); exit(2); }
    unsigned char *buffer = aligned_alloc(4096, job->chunk);
    if (!buffer) { perror("aligned_alloc"); exit(2); }
    memset(buffer, 0x5a + (job->id & 31), job->chunk);
    for (int i = 0; i < job->ops && !atomic_load(job->stop); i++) {
        struct timespec now; clock_gettime(CLOCK_MONOTONIC, &now);
        if (now.tv_sec > job->deadline.tv_sec || (now.tv_sec == job->deadline.tv_sec && now.tv_nsec >= job->deadline.tv_nsec)) break;
        uint64_t start = now_ns();
        off_t offset = (off_t)((uint64_t)(i % 256) * (uint64_t)job->chunk);
        ssize_t n = pwrite(fd, buffer, job->chunk, offset);
        if (n != (ssize_t)job->chunk) {
            fprintf(stderr, "pwrite n=%zd offset=%lld chunk=%zu: %s\n", n, (long long)offset, job->chunk, strerror(errno));
            exit(2);
        }
        add_sample(&job->latency, now_ns() - start);
    }
    fsync(fd);
    free(buffer);
    close(fd);
    return NULL;
}

typedef struct {
    int id;
    int file_count;
    int ops;
    atomic_int *stop;
    struct timespec deadline;
    samples metadata;
    samples cached_read;
} hot_job;

static void *hot_worker(void *arg) {
    hot_job *job = arg;
    char path[256];
    snprintf(path, sizeof(path), "/work/hot-%d.bin", job->id % job->file_count);
    int fd = open(path, O_RDONLY);
    if (fd < 0) { fprintf(stderr, "open %s: %s\n", path, strerror(errno)); exit(2); }
    unsigned char buffer[4096];
    struct stat st;
    if (fstat(fd, &st)) { perror("fstat"); exit(2); }
    for (int i = 0; i < job->ops && !atomic_load(job->stop); i++) {
        struct timespec now; clock_gettime(CLOCK_MONOTONIC, &now);
        if (now.tv_sec > job->deadline.tv_sec || (now.tv_sec == job->deadline.tv_sec && now.tv_nsec >= job->deadline.tv_nsec)) break;
        uint64_t start = now_ns();
        if (fstat(fd, &st)) { perror("fstat loop"); exit(2); }
        add_sample(&job->metadata, now_ns() - start);
        start = now_ns();
        ssize_t n = pread(fd, buffer, sizeof(buffer), 0);
        if (n != (ssize_t)sizeof(buffer)) { fprintf(stderr, "hot read %zd\n", n); exit(2); }
        add_sample(&job->cached_read, now_ns() - start);
    }
    close(fd);
    return NULL;
}

static void merge_samples(samples *dest, const samples *source) {
    for (size_t i = 0; i < source->count; i++) add_sample(dest, source->values[i]);
}

static void print_class(const char *name, const samples *s) {
    uint64_t min_value = 0, max_value = 0;
    if (s->count) {
        uint64_t *copy = malloc(s->count * sizeof(uint64_t));
        if (!copy) { perror("malloc"); exit(2); }
        memcpy(copy, s->values, s->count * sizeof(uint64_t));
        qsort(copy, s->count, sizeof(uint64_t), cmp_u64);
        min_value = copy[0];
        max_value = copy[s->count - 1];
        free(copy);
    }
    printf("\"%s\":{\"count\":%zu,\"p50Ns\":%llu,\"p95Ns\":%llu,\"p99Ns\":%llu,\"minNs\":%llu,\"maxNs\":%llu}",
        name, s->count,
        (unsigned long long)percentile(s, 0.50),
        (unsigned long long)percentile(s, 0.95),
        (unsigned long long)percentile(s, 0.99),
        (unsigned long long)min_value,
        (unsigned long long)max_value);
}

int main(int argc, char **argv) {
    if (argc != 9) {
        fprintf(stderr, "usage: %s readers writers hot_workers cold_seconds hot_ops chunk_mib file_count file_size_mib\n", argv[0]);
        return 2;
    }
    int readers = atoi(argv[1]);
    int writers = atoi(argv[2]);
    int hot_workers = atoi(argv[3]);
    int cold_seconds = atoi(argv[4]);
    int hot_ops = atoi(argv[5]);
    size_t chunk = (size_t)atoi(argv[6]) * 1024 * 1024;
    int file_count = atoi(argv[7]);
    int file_size_mib = atoi(argv[8]);
    if (readers < 1 || writers < 1 || hot_workers < 1 || cold_seconds < 1 || hot_ops < 1 || chunk < 4096 || file_count < 1) return 2;

    mkdir("/work/write", 0777);
    for (int i = 0; i < file_count; i++) {
        char path[256];
        snprintf(path, sizeof(path), "/work/cold-%d.bin", i);
        int fd = open(path, O_RDONLY);
        if (fd >= 0) {
            posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED);
            close(fd);
        }
    }

    pthread_t cold_threads[128], hot_threads[128];
    cold_job reader_jobs[64], writer_jobs[64];
    hot_job hot_jobs[64];
    if (readers > 64 || writers > 64 || hot_workers > 64) { fprintf(stderr, "too many workers\n"); return 2; }

    atomic_int stop = 0;
    struct timespec cold_deadline;
    clock_gettime(CLOCK_MONOTONIC, &cold_deadline);
    cold_deadline.tv_sec += cold_seconds;

    struct rusage before, after;
    getrusage(RUSAGE_SELF, &before);
    uint64_t started = now_ns();
    int cold_count = 0;
    for (int i = 0; i < readers; i++) {
        reader_jobs[i] = (cold_job){ .id = i, .file_count = file_count, .ops = cold_seconds * 200, .chunk = chunk,
            .file_size = (off_t)file_size_mib * 1024 * 1024, .stop = &stop, .deadline = cold_deadline };
        if (pthread_create(&cold_threads[cold_count++], NULL, cold_reader, &reader_jobs[i])) { perror("pthread_create"); return 2; }
    }
    for (int i = 0; i < writers; i++) {
        writer_jobs[i] = (cold_job){ .id = i, .file_count = file_count, .ops = cold_seconds * 200, .chunk = chunk,
            .file_size = (off_t)file_size_mib * 1024 * 1024, .stop = &stop, .deadline = cold_deadline };
        if (pthread_create(&cold_threads[cold_count++], NULL, cold_writer, &writer_jobs[i])) { perror("pthread_create"); return 2; }
    }

    struct timespec warmup = { .tv_sec = 1, .tv_nsec = 0 };
    nanosleep(&warmup, NULL);
    struct timespec hot_deadline;
    clock_gettime(CLOCK_MONOTONIC, &hot_deadline);
    hot_deadline.tv_sec += cold_seconds - 1;
    int hot_count = 0;
    for (int i = 0; i < hot_workers; i++) {
        hot_jobs[i] = (hot_job){ .id = i, .file_count = file_count, .ops = hot_ops, .stop = &stop, .deadline = hot_deadline };
        if (pthread_create(&hot_threads[hot_count++], NULL, hot_worker, &hot_jobs[i])) { perror("pthread_create"); return 2; }
    }
    for (int i = 0; i < hot_count; i++) pthread_join(hot_threads[i], NULL);
    atomic_store(&stop, 1);
    for (int i = 0; i < cold_count; i++) pthread_join(cold_threads[i], NULL);
    uint64_t elapsed = now_ns() - started;
    getrusage(RUSAGE_SELF, &after);

    samples reads = {0}, writes = {0}, metadata = {0}, cached = {0};
    for (int i = 0; i < readers; i++) merge_samples(&reads, &reader_jobs[i].latency);
    for (int i = 0; i < writers; i++) merge_samples(&writes, &writer_jobs[i].latency);
    for (int i = 0; i < hot_workers; i++) {
        merge_samples(&metadata, &hot_jobs[i].metadata);
        merge_samples(&cached, &hot_jobs[i].cached_read);
    }
    double read_bytes = (double)reads.count * (double)chunk;
    double write_bytes = (double)writes.count * (double)chunk;
    printf("{\n");
    printf("  \"kind\":\"measure-peer-mixed-guest\",\n");
    printf("  \"workers\":{\"readers\":%d,\"writers\":%d,\"hot\":%d},\n", readers, writers, hot_workers);
    printf("  \"phases\":{\"coldSeconds\":%d,\"hotOpsPerWorker\":%d,\"chunkBytes\":%zu},\n", cold_seconds, hot_ops, chunk);
    printf("  \"elapsedNs\":%llu,\n", (unsigned long long)elapsed);
    printf("  \"throughputMiBps\":{\"read\":%.6f,\"write\":%.6f,\"total\":%.6f},\n",
        read_bytes / 1048576.0 / (elapsed / 1e9),
        write_bytes / 1048576.0 / (elapsed / 1e9),
        (read_bytes + write_bytes) / 1048576.0 / (elapsed / 1e9));
    printf("  \"cpuMicros\":{\"user\":%lld,\"system\":%lld},\n",
        (long long)(after.ru_utime.tv_sec * 1000000LL + after.ru_utime.tv_usec - before.ru_utime.tv_sec * 1000000LL - before.ru_utime.tv_usec),
        (long long)(after.ru_stime.tv_sec * 1000000LL + after.ru_stime.tv_usec - before.ru_stime.tv_sec * 1000000LL - before.ru_stime.tv_usec));
    printf("  \"classes\":{\n");
    print_class("coldRead", &reads); printf(",\n");
    print_class("coldWrite", &writes); printf(",\n");
    print_class("hotMetadata", &metadata); printf(",\n");
    print_class("hotCachedRead", &cached);
    printf("\n  }\n}\n");
    return 0;
}
