#define _GNU_SOURCE
#include "protocol.h"

#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static bool fill(struct shim_reader *r) {
    if (r->pos < r->end) return true;
    ssize_t n;
    do {
        n = read(r->fd, r->buf, sizeof(r->buf));
    } while (n < 0 && errno == EINTR);
    if (n <= 0) return false;
    r->pos = 0;
    r->end = (size_t)n;
    return true;
}

bool shim_read_bytes(struct shim_reader *r, void *buf, size_t len) {
    unsigned char *dest = buf;
    while (len) {
        if (!fill(r)) return false;
        size_t n = r->end - r->pos;
        if (n > len) n = len;
        memcpy(dest, r->buf + r->pos, n);
        dest += n;
        len -= n;
        r->pos += n;
    }
    return true;
}

int shim_read_line(struct shim_reader *r, char *buf, size_t prefix) {
    while (prefix < SHIM_FRAME_MAX && fill(r)) {
        size_t avail = r->end - r->pos;
        if (avail > SHIM_FRAME_MAX - prefix) avail = SHIM_FRAME_MAX - prefix;
        const unsigned char *p = r->buf + r->pos;
        const unsigned char *lf = memchr(p, '\n', avail);
        size_t n = lf ? (size_t)(lf - p) : avail;
        memcpy(buf + prefix, p, n);
        prefix += n;
        r->pos += n;
        if (lf) {
            r->pos++;
            return (int)prefix;
        }
    }
    return -1;
}

static int peek(struct shim_json *j) {
    return j->p < j->n ? (unsigned char)j->s[j->p] : -1;
}

static void skip_space(struct shim_json *j) {
    for (;;) {
        int c = peek(j);
        if (c != ' ' && c != '\t' && c != '\r' && c != '\n') return;
        j->p++;
    }
}

static bool take(struct shim_json *j, char c) {
    if (peek(j) != c) return false;
    j->p++;
    return true;
}

void shim_json_expect(struct shim_json *j, char c) {
    skip_space(j);
    if (!take(j, c)) shim_invalid();
}

bool shim_json_next(struct shim_json *j, char end, bool *first) {
    skip_space(j);
    if (take(j, end)) return false;
    if (!*first && !take(j, ',')) shim_invalid();
    *first = false;
    return true;
}

static void literal(struct shim_json *j, const char *s, size_t len) {
    if (j->n - j->p < len || memcmp(j->s + j->p, s, len) != 0) shim_invalid();
    j->p += len;
}

void shim_json_true(struct shim_json *j) {
    skip_space(j);
    literal(j, "true", 4);
}

bool shim_json_null(struct shim_json *j) {
    skip_space(j);
    if (peek(j) != 'n') return false;
    literal(j, "null", 4);
    return true;
}

static int hex_digit(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static unsigned hex_escape(struct shim_json *j) {
    unsigned value = 0;
    for (int i = 0; i < 4; i++) {
        int digit = hex_digit(peek(j));
        if (digit < 0) shim_invalid();
        j->p++;
        value = (value << 4) | (unsigned)digit;
    }
    return value;
}

static unsigned unicode_escape(struct shim_json *j) {
    unsigned high = hex_escape(j);
    if (high >= 0xd800 && high <= 0xdbff) {
        size_t next = j->p;
        if (take(j, '\\') && take(j, 'u')) {
            unsigned low = hex_escape(j);
            if (low >= 0xdc00 && low <= 0xdfff)
                return 0x10000 + ((high - 0xd800) << 10) + low - 0xdc00;
        }
        j->p = next;
    }
    /* Match Go's encoding/json for unpaired surrogates. */
    return high >= 0xd800 && high <= 0xdfff ? 0xfffd : high;
}

static size_t utf8(unsigned value, char *out) {
    if (value < 0x80) {
        out[0] = (char)value;
        return 1;
    }
    if (value < 0x800) {
        out[0] = (char)(0xc0 | (value >> 6));
        out[1] = (char)(0x80 | (value & 0x3f));
        return 2;
    }
    if (value < 0x10000) {
        out[0] = (char)(0xe0 | (value >> 12));
        out[1] = (char)(0x80 | ((value >> 6) & 0x3f));
        out[2] = (char)(0x80 | (value & 0x3f));
        return 3;
    }
    out[0] = (char)(0xf0 | (value >> 18));
    out[1] = (char)(0x80 | ((value >> 12) & 0x3f));
    out[2] = (char)(0x80 | ((value >> 6) & 0x3f));
    out[3] = (char)(0x80 | (value & 0x3f));
    return 4;
}

static char *json_string(struct shim_json *j, bool keep) {
    shim_json_expect(j, '"');
    size_t begin = j->p;
    /* Locate the end before allocating. A decoded string never exceeds its wire size. */
    while (peek(j) != '"') {
        int c = peek(j);
        if (c < 0x20) shim_invalid();
        j->p++;
        if (c == '\\') {
            if (peek(j) < 0x20) shim_invalid();
            j->p++;
        }
    }
    size_t end = j->p;
    char *value = keep ? malloc(end - begin + 1) : NULL;
    if (keep && !value) shim_invalid();
    size_t len = 0;
    j->p = begin;
    while (j->p < end) {
        unsigned c = (unsigned char)j->s[j->p++];
        if (c == '\\') {
            switch (j->s[j->p++]) {
                case 'b': c = '\b'; break;
                case 'f': c = '\f'; break;
                case 'n': c = '\n'; break;
                case 'r': c = '\r'; break;
                case 't': c = '\t'; break;
                case '/': c = '/'; break;
                case '"': c = '"'; break;
                case '\\': c = '\\'; break;
                case 'u': {
                    unsigned code = unicode_escape(j);
                    if (keep) {
                        if (!code) shim_invalid();
                        len += utf8(code, value + len);
                    }
                    continue;
                }
                default: shim_invalid();
            }
        }
        if (keep) value[len++] = (char)c;
    }
    j->p++;
    if (keep) value[len] = 0;
    return value;
}

char *shim_json_string(struct shim_json *j) {
    return json_string(j, true);
}

static bool digit(int c) {
    return c >= '0' && c <= '9';
}

uint64_t shim_json_uint(struct shim_json *j, uint64_t max) {
    skip_space(j);
    if (!digit(peek(j))) shim_invalid();
    if (take(j, '0')) return 0;
    uint64_t value = 0;
    while (digit(peek(j))) {
        unsigned d = (unsigned)(j->s[j->p++] - '0');
        if (value > max / 10 || (value == max / 10 && d > max % 10)) shim_invalid();
        value = value * 10 + d;
    }
    return value;
}

static void digits(struct shim_json *j) {
    if (!digit(peek(j))) shim_invalid();
    do {
        j->p++;
    } while (digit(peek(j)));
}

static void skip_value(struct shim_json *j, unsigned depth) {
    if (depth == 0) shim_invalid();
    skip_space(j);
    int c = peek(j);
    switch (c) {
        case '"': json_string(j, false); return;
        case 'n': literal(j, "null", 4); return;
        case 't': literal(j, "true", 4); return;
        case 'f': literal(j, "false", 5); return;
        case '{':
        case '[': {
            j->p++;
            bool first = true;
            while (shim_json_next(j, c == '{' ? '}' : ']', &first)) {
                if (c == '{') {
                    json_string(j, false);
                    shim_json_expect(j, ':');
                }
                skip_value(j, depth - 1);
            }
            return;
        }
        default:
            take(j, '-');
            if (!take(j, '0')) digits(j);
            if (take(j, '.')) digits(j);
            if (take(j, 'e') || take(j, 'E')) {
                if (!take(j, '+')) take(j, '-');
                digits(j);
            }
    }
}

void shim_json_skip(struct shim_json *j) {
    skip_value(j, 32);
}

char **shim_json_strings(struct shim_json *j) {
    shim_json_expect(j, '[');
    size_t cap = 8, count = 0;
    char **out = malloc(cap * sizeof(*out));
    if (!out) shim_invalid();
    bool first = true;
    while (shim_json_next(j, ']', &first)) {
        /* Each value consumes at least two bytes of the capped frame. */
        if (count == cap - 1) {
            cap *= 2;
            out = realloc(out, cap * sizeof(*out));
            if (!out) shim_invalid();
        }
        out[count++] = shim_json_string(j);
    }
    out[count] = NULL;
    return out;
}

bool shim_process_id(const char *id, unsigned char raw[16]) {
    if (strlen(id) != 36) return false;
    size_t pos = 0;
    for (size_t i = 0; i < 16; i++) {
        if ((i == 4 || i == 6 || i == 8 || i == 10) && id[pos++] != '-') return false;
        unsigned char hi = (unsigned char)id[pos++];
        unsigned char lo = (unsigned char)id[pos++];
        int a = hex_digit(hi), b = hex_digit(lo);
        if (a < 0 || b < 0 || (hi >= 'A' && hi <= 'F') || (lo >= 'A' && lo <= 'F')) return false;
        raw[i] = (unsigned char)((a << 4) | b);
    }
    return true;
}

int shim_internal_fd(int fd) {
    if (fd < 0) _exit(255);
    if (fd > STDERR_FILENO) return fd;
    int moved = fcntl(fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
    close(fd);
    if (moved < 0) _exit(255);
    return moved;
}

// A test names its own socket, because every process in the network namespace shares these names.
#ifndef SPAN_STUB_SOCKET
#define SPAN_STUB_SOCKET "fabric-span.stub"
#endif

int shim_connect_supervisor(void) {
    static const char name[] = "\0" SPAN_STUB_SOCKET;
    int fd = shim_internal_fd(socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0));
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    memcpy(addr.sun_path, name, sizeof(name) - 1);
    size_t len = offsetof(struct sockaddr_un, sun_path) + sizeof(name) - 1;
    if (connect(fd, (struct sockaddr *)&addr, (socklen_t)len) != 0) _exit(255);
    return fd;
}
