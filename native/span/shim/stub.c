#define _GNU_SOURCE
#include "protocol.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define STREAM_CREDIT (1u << 20)

static const int forwarded[] = {SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2, SIGALRM, SIGWINCH};
static volatile sig_atomic_t signal_write_fd = -1;
static pthread_mutex_t socket_mu = PTHREAD_MUTEX_INITIALIZER;

struct chunk {
    size_t len;
    struct chunk *next;
    unsigned char data[];
};

struct stream {
    int fd, sock;
    const char *id;
    pthread_mutex_t mu;
    pthread_cond_t cond;
    pthread_t thread;
    struct chunk *head, *tail;
    size_t queued;
    bool finish, broken, end;
};

_Noreturn void shim_invalid(void) {
    _exit(255);
}

static void signal_handler(int sig) {
    int saved = errno;
    if (signal_write_fd >= 0) {
        unsigned char byte = (unsigned char)sig;
        ssize_t ignored = write(signal_write_fd, &byte, 1);
        (void)ignored;
    }
    errno = saved;
}

static void send_bytes(int sock, const void *data, size_t len) {
    const unsigned char *bytes = data;
    size_t offset = 0;
    while (offset < len) {
        ssize_t n = send(sock, bytes + offset, len - offset, MSG_NOSIGNAL);
        if (n > 0) offset += (size_t)n;
        else if (n == 0 || errno != EINTR) shim_invalid();
    }
}

__attribute__((format(printf, 2, 3)))
static void send_control(int sock, const char *format, ...) {
    /* An ID is 36 ASCII bytes. These controls carry at most two small integers. */
    char line[128];
    va_list args;
    va_start(args, format);
    int len = vsnprintf(line, sizeof(line), format, args);
    va_end(args);
    if (len < 0 || (size_t)len >= sizeof(line)) shim_invalid();
    pthread_mutex_lock(&socket_mu);
    send_bytes(sock, line, (size_t)len);
    pthread_mutex_unlock(&socket_mu);
}

static void *writer_main(void *arg) {
    struct stream *s = arg;
    for (;;) {
        pthread_mutex_lock(&s->mu);
        while (!s->head && !s->finish) pthread_cond_wait(&s->cond, &s->mu);
        struct chunk *c = s->head;
        if (c) {
            s->head = c->next;
            if (!s->head) s->tail = NULL;
        }
        pthread_mutex_unlock(&s->mu);
        if (!c) {
            if (s->end) close(s->fd);
            return NULL;
        }

        size_t off = 0;
        while (off < c->len) {
            ssize_t n = write(s->fd, c->data + off, c->len - off);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            off += (size_t)n;
            pthread_mutex_lock(&s->mu);
            s->queued -= (size_t)n;
            pthread_mutex_unlock(&s->mu);
            send_control(s->sock, "{\"t\":\"credit\",\"id\":\"%s\",\"fd\":%d,\"bytes\":%zd}\n", s->id, s->fd, n);
        }
        bool failed = off != c->len;
        free(c);
        if (failed) {
            pthread_mutex_lock(&s->mu);
            s->broken = true;
            while (s->head) {
                struct chunk *next = s->head->next;
                free(s->head);
                s->head = next;
            }
            s->tail = NULL;
            s->queued = 0;
            pthread_mutex_unlock(&s->mu);
            send_control(s->sock, "{\"t\":\"closed\",\"id\":\"%s\",\"fd\":%d}\n", s->id, s->fd);
            return NULL;
        }
    }
}

static void stream_push(struct stream *s, struct chunk *c) {
    pthread_mutex_lock(&s->mu);
    if (s->broken) {
        pthread_mutex_unlock(&s->mu);
        free(c);
        return;
    }
    if (s->finish || c->len > STREAM_CREDIT - s->queued) shim_invalid();
    if (s->tail) s->tail->next = c;
    else s->head = c;
    s->tail = c;
    s->queued += c->len;
    pthread_cond_signal(&s->cond);
    pthread_mutex_unlock(&s->mu);
}

static void read_data(struct shim_reader *r, struct stream streams[3], const unsigned char id[16]) {
    unsigned char header[21];
    if (!shim_read_bytes(r, header, sizeof(header))) shim_invalid();
    unsigned fd = header[0];
    size_t size = (size_t)header[1] | ((size_t)header[2] << 8) | ((size_t)header[3] << 16) |
                  ((size_t)header[4] << 24);
    if (fd < 1 || fd > 2 || size == 0 || size > SHIM_DATA_MAX || memcmp(id, header + 5, 16))
        shim_invalid();
    struct chunk *c = malloc(sizeof(*c) + size);
    if (!c) shim_invalid();
    c->len = size;
    c->next = NULL;
    if (!shim_read_bytes(r, c->data, size)) shim_invalid();
    stream_push(&streams[fd], c);
}

struct control {
    char *type, *id, *path, **argv, **env, *error;
    int status, signal, fd, bytes, sockets;
    bool never_started, lost;
};

static struct control parse_control(const char *line, size_t len) {
    struct control f = {.status = -1, .fd = -1, .bytes = -1, .sockets = -1};
    struct shim_json j = {line, len, 0};
    shim_json_expect(&j, '{');
    bool first = true;
    while (shim_json_next(&j, '}', &first)) {
        char *key = shim_json_string(&j);
        shim_json_expect(&j, ':');
        if (!strcmp(key, "t") && !f.type) f.type = shim_json_string(&j);
        else if (!strcmp(key, "id") && !f.id) f.id = shim_json_string(&j);
        else if (!strcmp(key, "path") && !f.path) f.path = shim_json_string(&j);
        else if (!strcmp(key, "argv") && !f.argv) f.argv = shim_json_strings(&j);
        else if (!strcmp(key, "env") && !f.env) f.env = shim_json_strings(&j);
        else if (!strcmp(key, "status") && f.status < 0) f.status = (int)shim_json_uint(&j, 255);
        else if (!strcmp(key, "fd") && f.fd < 0) f.fd = (int)shim_json_uint(&j, 2);
        else if (!strcmp(key, "bytes") && f.bytes < 0) f.bytes = (int)shim_json_uint(&j, STREAM_CREDIT);
        else if (!strcmp(key, "sockets") && f.sockets < 0) f.sockets = (int)shim_json_uint(&j, 7);
        else if (!strcmp(key, "signal") && !f.signal) {
            f.signal = (int)shim_json_uint(&j, 64);
            if (!f.signal) shim_invalid();
        } else if (!strcmp(key, "error") && !f.error) f.error = shim_json_string(&j);
        else if (!strcmp(key, "neverStarted") && !f.never_started) {
            shim_json_true(&j);
            f.never_started = true;
        } else if (!strcmp(key, "lost") && !f.lost) {
            shim_json_true(&j);
            f.lost = true;
        }
        else if (!strcmp(key, "root") || !strcmp(key, "target") || !strcmp(key, "cwd") || !strcmp(key, "stdin") ||
                 !strcmp(key, "uid") || !strcmp(key, "gid") || !strcmp(key, "groups") ||
                 !strcmp(key, "umask") || !strcmp(key, "rlimits") || !strcmp(key, "userMs") ||
                 !strcmp(key, "systemMs") || !strcmp(key, "elapsedMs") || !strcmp(key, "maxRssKiB")) {
            shim_json_skip(&j);
        } else {
            shim_invalid();
        }
        free(key);
    }
    if (j.p != j.n || !f.type || !f.id) shim_invalid();
    return f;
}

static void set_comm(const char *path) {
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;
    int fd = open("/proc/self/comm", O_WRONLY | O_CLOEXEC);
    if (fd >= 0) {
        ssize_t ignored = write(fd, base, strnlen(base, 15));
        (void)ignored;
        close(fd);
    }
}

static void start_streams(struct stream streams[3], const char *id, int sock) {
    for (int fd = 1; fd <= 2; fd++) {
        struct stream *s = &streams[fd];
        /* Write to the caller's own file descriptions without changing their flags or offsets. */
        s->fd = fd;
        s->id = id;
        s->sock = sock;
        if (pthread_mutex_init(&s->mu, NULL) || pthread_cond_init(&s->cond, NULL) ||
            pthread_create(&s->thread, NULL, writer_main, s)) shim_invalid();
    }
}

static void finish_stream(struct stream *s, bool end) {
    pthread_mutex_lock(&s->mu);
    if (end) s->end = true;
    s->finish = true;
    pthread_cond_signal(&s->cond);
    pthread_mutex_unlock(&s->mu);
}

static void drain_streams(struct stream streams[3]) {
    for (int fd = 1; fd <= 2; fd++) finish_stream(&streams[fd], false);
    for (int fd = 1; fd <= 2; fd++) pthread_join(streams[fd].thread, NULL);
}

static void send_input(int sock, const char *id, const unsigned char raw_id[16], size_t *credit, bool *ended) {
    unsigned char data[32768], header[22] = {0};
    size_t limit = *credit < sizeof(data) ? *credit : sizeof(data);
    ssize_t count = recv(0, data, limit, MSG_DONTWAIT);
    if (count < 0 && (errno == EINTR || errno == EAGAIN)) return;
    if (count <= 0) {
        *ended = true;
        send_control(sock, "{\"t\":\"in-end\",\"id\":\"%s\"}\n", id);
        return;
    }
    size_t n = (size_t)count;
    for (int i = 0; i < 4; i++) header[2 + i] = (unsigned char)(n >> (8 * i));
    memcpy(header + 6, raw_id, 16);
    pthread_mutex_lock(&socket_mu);
    send_bytes(sock, header, sizeof(header));
    send_bytes(sock, data, n);
    pthread_mutex_unlock(&socket_mu);
    *credit -= n;
}

static void free_strings(char **values) {
    for (size_t i = 0; values[i]; i++) free(values[i]);
    free(values);
}

static _Noreturn void die_by_signal(int sig) {
    struct sigaction act = {.sa_handler = SIG_DFL};
    sigemptyset(&act.sa_mask);
    sigaction(sig, &act, NULL);
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, sig);
    pthread_sigmask(SIG_UNBLOCK, &mask, NULL);
    raise(sig);
    _exit(128 + sig);
}

int main(void) {
    int sigpipe[2];
    if (pipe2(sigpipe, O_CLOEXEC | O_NONBLOCK) != 0) shim_invalid();
    sigpipe[0] = shim_internal_fd(sigpipe[0]);
    signal_write_fd = shim_internal_fd(sigpipe[1]);

    struct sigaction act = {.sa_handler = signal_handler};
    sigemptyset(&act.sa_mask);
    for (size_t i = 0; i < sizeof(forwarded) / sizeof(*forwarded); i++) {
        struct sigaction old;
        if (sigaction(forwarded[i], NULL, &old) != 0) shim_invalid();
        if (old.sa_handler != SIG_IGN && sigaction(forwarded[i], &act, NULL) != 0) shim_invalid();
    }
    struct sigaction old_pipe;
    act.sa_handler = SIG_IGN;
    if (sigaction(SIGPIPE, &act, &old_pipe) != 0) shim_invalid();

    int sock = shim_connect_supervisor();
    struct shim_reader reader = {.fd = sock};
    struct stream streams[3] = {0};
    struct control spawn = {0}, ended;
    unsigned char id[16];
    size_t input_credit = 0;
    bool input_ended = false;

    for (;;) {
        bool buffered = reader.pos < reader.end;
        struct pollfd fds[] = {
            {.fd = sock, .events = POLLIN},
            {.fd = spawn.id ? sigpipe[0] : -1, .events = POLLIN},
            {.fd = input_credit && !input_ended ? 0 : -1, .events = POLLIN},
        };
        if (poll(fds, 3, buffered ? 0 : -1) < 0) {
            if (errno == EINTR) continue;
            shim_invalid();
        }
        if (fds[2].revents) send_input(sock, spawn.id, id, &input_credit, &input_ended);
        if (fds[1].revents & POLLIN) {
            unsigned char signals[64];
            ssize_t n = read(sigpipe[0], signals, sizeof(signals));
            for (ssize_t i = 0; i < n; i++)
                send_control(sock, "{\"t\":\"signal\",\"id\":\"%s\",\"signal\":%u}\n", spawn.id, (unsigned)signals[i]);
        }
        if (!buffered && !fds[0].revents) continue;
        unsigned char marker;
        if (!shim_read_bytes(&reader, &marker, 1)) shim_invalid();
        if (marker == 0 && spawn.id) {
            read_data(&reader, streams, id);
            continue;
        }
        if (marker != '{') shim_invalid();
        /* No initializer: the 4 MiB buffer belongs in bss, not in the executable's data segment. */
        static char line[SHIM_FRAME_MAX];
        line[0] = '{';
        int len = shim_read_line(&reader, line, 1);
        if (len < 0) shim_invalid();
        struct control f = parse_control(line, (size_t)len);
        int outcomes = (f.status >= 0) + !!f.signal + !!f.error;
        bool has_exec = f.path || f.argv || f.env;
        if (!strcmp(f.type, "spawn") && !spawn.id && !outcomes && f.path && *f.path && f.argv && f.env &&
            shim_process_id(f.id, id)) {
            spawn = f;
            if (spawn.sockets < 0) spawn.sockets = 0;
            set_comm(spawn.path);
            start_streams(streams, spawn.id, sock);
        } else if (!strcmp(f.type, "out-end") && spawn.id && !strcmp(f.id, spawn.id) && f.fd > 0 &&
                   (spawn.sockets & (1 << f.fd))) {
            finish_stream(&streams[f.fd], true);
            free(f.id);
        } else if (!strcmp(f.type, "credit") && spawn.id && !strcmp(f.id, spawn.id) && f.fd == 0 &&
                   (spawn.sockets & 1) && f.bytes > 0 && (size_t)f.bytes <= STREAM_CREDIT - input_credit) {
            input_credit += (size_t)f.bytes;
            free(f.id);
        } else if (!strcmp(f.type, "in-end") && spawn.id && !strcmp(f.id, spawn.id) && (spawn.sockets & 1)) {
            input_ended = true;
            close(0);
            free(f.id);
        } else if (!strcmp(f.type, "exit") && !has_exec && outcomes == 1) {
            if (!spawn.id) {
                if (f.error) dprintf(2, "fabric-span: stub: %s\n", f.error);
                shim_invalid();
            }
            if (strcmp(f.id, spawn.id)) shim_invalid();
            if (f.lost) {
                if (f.signal != SIGKILL) shim_invalid();
                die_by_signal(SIGKILL);
            }
            if (f.error && !f.never_started) shim_invalid();
            ended = f;
            free(f.id);
            free(f.type);
            break;
        } else if (strcmp(f.type, "stats") || !spawn.id || strcmp(f.id, spawn.id) || outcomes || has_exec) {
            shim_invalid();
        } else {
            free(f.id);
        }
        free(f.type);
    }

    /* Only a complete exit outcome drains the caller's descriptors. A failed transport exits immediately. */
    drain_streams(streams);
    free(spawn.id);
    if (ended.status >= 0) {
        free(spawn.path);
        free_strings(spawn.argv);
        free_strings(spawn.env);
        return ended.status;
    }
    if (ended.signal) die_by_signal(ended.signal);
    free(ended.error);
    if (sigaction(SIGPIPE, &old_pipe, NULL) != 0) shim_invalid();
    execve(spawn.path, spawn.argv, spawn.env);
    int err = errno;
    dprintf(2, "fabric-span: %s: %s\n", spawn.path, strerror(err));
    _exit(err == ENOENT ? 127 : 126);
}
