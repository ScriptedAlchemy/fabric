#ifndef FABRIC_SPAN_SHIM_PROTOCOL_H
#define FABRIC_SPAN_SHIM_PROTOCOL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define SHIM_FRAME_MAX (4u << 20)
#define SHIM_DATA_MAX (64u << 10)

struct shim_reader {
    int fd;
    size_t pos, end;
    unsigned char buf[8192];
};

bool shim_read_bytes(struct shim_reader *r, void *buf, size_t len);
/* Read through LF, including any prefix already in buf. Return the length before LF, or -1. */
int shim_read_line(struct shim_reader *r, char *buf, size_t prefix);

struct shim_json { const char *s; size_t n, p; };

_Noreturn void shim_invalid(void);
void shim_json_expect(struct shim_json *j, char c);
void shim_json_true(struct shim_json *j);
bool shim_json_next(struct shim_json *j, char end, bool *first);
bool shim_json_null(struct shim_json *j);
void shim_json_skip(struct shim_json *j);
char *shim_json_string(struct shim_json *j);
uint64_t shim_json_uint(struct shim_json *j, uint64_t max);
char **shim_json_strings(struct shim_json *j);

bool shim_process_id(const char *id, unsigned char raw[16]);
int shim_internal_fd(int fd);
int shim_connect_supervisor(void);

#endif
