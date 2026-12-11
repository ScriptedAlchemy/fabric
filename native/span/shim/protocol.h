#ifndef FABRIC_SPAN_SHIM_PROTOCOL_H
#define FABRIC_SPAN_SHIM_PROTOCOL_H
#include <stddef.h>

#define SHIM_FRAME_MAX (4u << 20)
#define SHIM_DATA_MAX (64u << 10)

struct shim_writer { unsigned char buf[SHIM_FRAME_MAX + 1]; size_t len; };
struct shim_json { const char *s; size_t n, p; };

void shim_write_all(int fd, const void *buf, size_t len);
void shim_wput(struct shim_writer *w, const void *data, size_t n);
void shim_wstr(struct shim_writer *w, const char *s);
void shim_wjson(struct shim_writer *w, const char *s);
void shim_wbytes(struct shim_writer *w, const unsigned char *data, size_t n);
void shim_frame_begin(struct shim_writer *w, const char *type);
void shim_frame_end(struct shim_writer *w, int fd);

void shim_json_ws(struct shim_json *j);
int shim_json_peek(struct shim_json *j);
void shim_json_expect(struct shim_json *j, char c);
char *shim_json_string(struct shim_json *j);
long long shim_json_number(struct shim_json *j);
void shim_json_skip(struct shim_json *j);
char *shim_field_string(const char *line, size_t n, const char *name);
int shim_field_int(const char *line, size_t n, const char *name, int *found);
int shim_field_is_string(const char *line, size_t n, const char *name);
char **shim_string_array(const char *line, size_t n, const char *name);
int shim_connect_supervisor(void);
#endif
