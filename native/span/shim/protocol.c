#define _GNU_SOURCE
#include "protocol.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

void shim_write_all(int fd, const void *buf, size_t len) {
    const unsigned char *p = buf;
    while (len) {
        ssize_t n = write(fd, p, len);
        if (n > 0) {
            p += n;
            len -= (size_t)n;
        } else if (n < 0 && errno == EINTR) {
            continue;
        } else {
            _exit(255);
        }
    }
}

void shim_wput(struct shim_writer *w, const void *data, size_t n) {
    if (w->len + n > sizeof(w->buf)) _exit(255);
    memcpy(w->buf + w->len, data, n);
    w->len += n;
}

void shim_wstr(struct shim_writer *w, const char *s) {
    shim_wput(w, s, strlen(s));
}

void shim_wjson(struct shim_writer *w, const char *s) {
    shim_wstr(w, "\"");
    for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
        unsigned char c = *p;
        switch (c) {
            case '"': shim_wstr(w, "\\\""); break;
            case '\\': shim_wstr(w, "\\\\"); break;
            case '\b': shim_wstr(w, "\\b"); break;
            case '\f': shim_wstr(w, "\\f"); break;
            case '\n': shim_wstr(w, "\\n"); break;
            case '\r': shim_wstr(w, "\\r"); break;
            case '\t': shim_wstr(w, "\\t"); break;
            default:
                if (c < 0x20) {
                    char e[8];
                    snprintf(e, sizeof(e), "\\u%04x", c);
                    shim_wstr(w, e);
                } else {
                    shim_wput(w, p, 1);
                }
        }
    }
    shim_wstr(w, "\"");
}

void shim_frame_begin(struct shim_writer *w, const char *type) {
    w->len = 0;
    shim_wstr(w, "{\"t\":");
    shim_wjson(w, type);
    shim_wstr(w, ",");
}

void shim_frame_end(struct shim_writer *w, int fd) {
    shim_wput(w, "}\n", 2);
    shim_write_all(fd, w->buf, w->len);
    w->len = 0;
}

void shim_json_ws(struct shim_json *j) {
    while (j->p < j->n && strchr(" \t\r\n", j->s[j->p])) j->p++;
}

int shim_json_peek(struct shim_json *j) {
    return j->p < j->n ? (unsigned char)j->s[j->p] : EOF;
}

void shim_json_expect(struct shim_json *j, char c) {
    shim_json_ws(j);
    if (j->p >= j->n || j->s[j->p++] != c) _exit(255);
}

char *shim_json_string(struct shim_json *j) {
    shim_json_expect(j, '"');
    size_t cap = 64, len = 0;
    char *out = malloc(cap);
    if (!out) _exit(255);
    while (j->p < j->n) {
        unsigned char c = (unsigned char)j->s[j->p++];
        if (c == '"') {
            out[len] = 0;
            return out;
        }
        if (c == '\\' && j->p < j->n) {
            char e = j->s[j->p++];
            switch (e) {
                case 'n': c = '\n'; break;
                case 'r': c = '\r'; break;
                case 't': c = '\t'; break;
                case 'b': c = '\b'; break;
                case 'f': c = '\f'; break;
                case '/': c = '/'; break;
                case '"': c = '"'; break;
                case '\\': c = '\\'; break;
                case 'u': {
                    if (j->p + 4 > j->n) _exit(255);
                    unsigned v = 0;
                    for (int k = 0; k < 4; ++k) {
                        char h = j->s[j->p++];
                        v <<= 4;
                        if (h >= '0' && h <= '9') v |= (unsigned)(h - '0');
                        else if (h >= 'a' && h <= 'f') v |= (unsigned)(h - 'a' + 10);
                        else if (h >= 'A' && h <= 'F') v |= (unsigned)(h - 'A' + 10);
                        else _exit(255);
                    }
                    c = v < 0x80 ? (unsigned char)v : '?';
                    break;
                }
                default: c = (unsigned char)e;
            }
        }
        if (len + 1 >= cap) {
            cap *= 2;
            out = realloc(out, cap);
            if (!out) _exit(255);
        }
        out[len++] = (char)c;
    }
    _exit(255);
}

long long shim_json_number(struct shim_json *j) {
    shim_json_ws(j);
    int sign = 1;
    if (shim_json_peek(j) == '-') { j->p++; sign = -1; }
    long long v = 0;
    int any = 0;
    while (shim_json_peek(j) >= '0' && shim_json_peek(j) <= '9') {
        v = v * 10 + (j->s[j->p++] - '0');
        any = 1;
    }
    if (!any) _exit(255);
    return sign * v;
}

void shim_json_skip(struct shim_json *j) {
    shim_json_ws(j);
    int c = shim_json_peek(j);
    if (c == '"') {
        free(shim_json_string(j));
        return;
    }
    if (c == '{' || c == '[') {
        char open = (char)c, close = c == '{' ? '}' : ']';
        j->p++;
        int depth = 1;
        while (j->p < j->n && depth) {
            char ch = j->s[j->p++];
            if (ch == '"') { j->p--; free(shim_json_string(j)); }
            else if (ch == open) depth++;
            else if (ch == close) depth--;
        }
        return;
    }
    while (j->p < j->n && !strchr(",}]", j->s[j->p])) j->p++;
}

static char *extract_json_value(const char *line, size_t n, const char *name) {
    struct shim_json j = {line, n, 0};
    shim_json_expect(&j, '{');
    while (1) {
        shim_json_ws(&j);
        if (shim_json_peek(&j) == '}') return NULL;
        char *key = shim_json_string(&j);
        shim_json_expect(&j, ':');
        if (strcmp(key, name) == 0) {
            free(key);
            size_t consumed = (size_t)(j.s + j.p - line);
            size_t remaining = n - consumed;
            char *value = malloc(remaining + 1);
            if (!value) _exit(255);
            memcpy(value, j.s + j.p, remaining);
            value[remaining] = 0;
            return value;
        }
        free(key);
        shim_json_skip(&j);
        shim_json_ws(&j);
        if (shim_json_peek(&j) == ',') j.p++;
        else if (shim_json_peek(&j) == '}') return NULL;
    }
}

char *shim_field_string(const char *line, size_t n, const char *name) {
    char *value = extract_json_value(line, n, name);
    if (!value) return NULL;
    struct shim_json j = {value, strlen(value), 0};
    if (shim_json_peek(&j) != '"') { free(value); return NULL; }
    char *out = shim_json_string(&j);
    free(value);
    return out;
}

int shim_field_int(const char *line, size_t n, const char *name, int *found) {
    *found = 0;
    char *value = extract_json_value(line, n, name);
    if (!value) return 0;
    struct shim_json j = {value, strlen(value), 0};
    if (shim_json_peek(&j) != '-' && (shim_json_peek(&j) < '0' || shim_json_peek(&j) > '9')) {
        free(value); return 0;
    }
    *found = 1;
    int result = (int)shim_json_number(&j);
    free(value);
    return result;
}

int shim_field_is_string(const char *line, size_t n, const char *name) {
    char *value = extract_json_value(line, n, name);
    int result = value && value[0] == '"';
    free(value);
    return result;
}

char **shim_string_array(const char *line, size_t n, const char *name) {
    char *value = extract_json_value(line, n, name);
    if (!value) _exit(255);
    struct shim_json j = {value, strlen(value), 0};
    shim_json_expect(&j, '[');
    char **out = NULL;
    size_t count = 0, cap = 0;
    shim_json_ws(&j);
    if (shim_json_peek(&j) != ']') {
        while (1) {
            char *v = shim_json_string(&j);
            if (count == cap) {
                cap = cap ? cap * 2 : 8;
                out = realloc(out, cap * sizeof(*out));
                if (!out) _exit(255);
            }
            out[count++] = v;
            shim_json_ws(&j);
            if (shim_json_peek(&j) == ',') { j.p++; continue; }
            break;
        }
    }
    if (count == cap) {
        cap = cap ? cap : 1;
        out = realloc(out, cap * sizeof(*out));
    }
    if (!out) _exit(255);
    out[count] = NULL;
    free(value);
    return out;
}

int shim_connect_supervisor(void) {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) _exit(255);
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strcpy(addr.sun_path + 1, "fabric-span.stub");
    size_t len = offsetof(struct sockaddr_un, sun_path) + 1 + strlen("fabric-span.stub");
    if (connect(fd, (struct sockaddr *)&addr, (socklen_t)len) != 0) _exit(255);
    return fd;
}
