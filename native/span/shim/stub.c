#define _GNU_SOURCE
#include "protocol.h"
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/uio.h>
#include <unistd.h>

static const int forwarded[] = {SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGUSR1, SIGUSR2, SIGALRM, SIGWINCH};
static int signal_write_fd = -1;
static pthread_mutex_t socket_mu = PTHREAD_MUTEX_INITIALIZER;

struct chunk { unsigned char *data; size_t len; struct chunk *next; };
struct stream {
    int fd;
    pthread_mutex_t mu;
    pthread_cond_t cond;
    pthread_t thread;
    struct chunk *head, *tail;
    size_t queued;
    int finish, broken, started;
    char *id;
    int sock;
};

static void signal_handler(int sig) {
    if (signal_write_fd >= 0) {
        unsigned char b = (unsigned char)sig;
        ssize_t ignored_write = write(signal_write_fd, &b, 1); (void)ignored_write;
    }
}

static void send_control(int sock, const char *type, const char *id, int fd, long long bytes) {
    struct shim_writer w;
    shim_frame_begin(&w, type);
    shim_wstr(&w, "\"id\":"); shim_wjson(&w, id);
    char num[96];
    if (fd >= 0) snprintf(num, sizeof num, ",\"fd\":%d", fd);
    else num[0] = 0;
    shim_wstr(&w, num);
    if (bytes >= 0) snprintf(num, sizeof num, ",\"bytes\":%lld", bytes), shim_wstr(&w, num);
    pthread_mutex_lock(&socket_mu);
    shim_frame_end(&w, sock);
    pthread_mutex_unlock(&socket_mu);
}

static void send_signal(int sock, const char *id, int sig) {
    struct shim_writer w;
    shim_frame_begin(&w, "signal");
    shim_wstr(&w, "\"id\":"); shim_wjson(&w, id);
    char num[32]; snprintf(num, sizeof num, ",\"signal\":%d", sig); shim_wstr(&w, num);
    pthread_mutex_lock(&socket_mu);
    shim_frame_end(&w, sock);
    pthread_mutex_unlock(&socket_mu);
}

static void send_closed(int sock, const char *id, int fd) { send_control(sock, "closed", id, fd, -1); }
static void send_credit(int sock, const char *id, int fd, size_t n) { send_control(sock, "credit", id, fd, (long long)n); }

static void *writer_main(void *arg) {
    struct stream *s = arg;
    for (;;) {
        pthread_mutex_lock(&s->mu);
        while (!s->head && !s->finish) pthread_cond_wait(&s->cond, &s->mu);
        struct chunk *c = s->head;
        if (c) { s->head = c->next; if (!s->head) s->tail = NULL; }
        int finish = s->finish;
        pthread_mutex_unlock(&s->mu);
        if (!c) {
            if (finish) break;
            continue;
        }
        size_t off = 0;
        int failed = 0;
        while (off < c->len) {
            ssize_t n = write(s->fd, c->data + off, c->len - off);
            if (n > 0) { off += (size_t)n; send_credit(s->sock, s->id, s->fd, (size_t)n); }
            else if (n < 0 && errno == EINTR) continue;
            else { failed = 1; break; }
        }
        pthread_mutex_lock(&s->mu);
        s->queued -= c->len;
        pthread_mutex_unlock(&s->mu);
        free(c);
        if (failed) {
            pthread_mutex_lock(&s->mu);
            s->broken = 1;
            while (s->head) { struct chunk *q = s->head; s->head = q->next; free(q); }
            s->tail = NULL; s->queued = 0;
            pthread_mutex_unlock(&s->mu);
            send_closed(s->sock, s->id, s->fd);
            return NULL;
        }
    }
    return NULL;
}

static int stream_push(struct stream *s, const unsigned char *data, size_t n) {
    struct chunk *c = malloc(sizeof(*c) + n);
    if (!c) return -1;
    c->data = (unsigned char *)(c + 1);
    c->len = n;
    c->next = NULL;
    memcpy(c->data, data, n);
    pthread_mutex_lock(&s->mu);
    if (s->broken) { pthread_mutex_unlock(&s->mu); free(c); return 1; }
    if (s->queued + n > (1u << 20)) { pthread_mutex_unlock(&s->mu); free(c); return -1; }
    if (s->tail) s->tail->next = c; else s->head = c;
    s->tail = c; s->queued += n;
    pthread_cond_signal(&s->cond);
    pthread_mutex_unlock(&s->mu);
    return 0;
}

static void stream_finish(struct stream *s) {
    pthread_mutex_lock(&s->mu); s->finish = 1; pthread_cond_signal(&s->cond); pthread_mutex_unlock(&s->mu);
}

static void stream_join(struct stream *s) { if (s->started) pthread_join(s->thread, NULL); }

static int read_exact(int fd, unsigned char *buf, size_t n) {
    size_t got = 0;
    while (got < n) {
        ssize_t r = read(fd, buf + got, n - got);
        if (r == 0) return -1;
        if (r < 0) { if (errno == EINTR) continue; return -1; }
        got += (size_t)r;
    }
    return 0;
}

static int read_control_line(int fd, char *buf, size_t cap, size_t *len) {
    *len = 0;
    for (;;) {
        char c;
        ssize_t r = read(fd, &c, 1);
        if (r == 0) return *len ? -1 : 1;
        if (r < 0) { if (errno == EINTR) continue; return -1; }
        if (*len + 1 >= cap) return -1;
        buf[(*len)++] = c;
        if (c == '\n') { buf[*len - 1] = 0; return 0; }
    }
}

static void reset_caught(void) {
    for (size_t i = 0; i < sizeof forwarded / sizeof *forwarded; i++) {
        struct sigaction a; memset(&a, 0, sizeof a); a.sa_handler = SIG_DFL; sigemptyset(&a.sa_mask);
        sigaction(forwarded[i], &a, NULL);
    }
}

int main(void) {
    int ignored[64] = {0};
    struct sigaction old_pipe;
    if (sigaction(SIGPIPE, NULL, &old_pipe) != 0) memset(&old_pipe, 0, sizeof old_pipe);
    for (size_t i = 0; i < sizeof forwarded / sizeof *forwarded; i++) {
        struct sigaction old; memset(&old, 0, sizeof old);
        if (sigaction(forwarded[i], NULL, &old) == 0 && old.sa_handler == SIG_IGN) {
            ignored[forwarded[i]] = 1;
            continue;
        }
        struct sigaction act; memset(&act, 0, sizeof act); act.sa_handler = signal_handler; sigemptyset(&act.sa_mask);
        sigaction(forwarded[i], &act, NULL);
    }
    struct sigaction pipe_act;
    memset(&pipe_act, 0, sizeof pipe_act);
    pipe_act.sa_handler = SIG_IGN;
    sigemptyset(&pipe_act.sa_mask);
    sigaction(SIGPIPE, &pipe_act, NULL);

    int sigpipe[2];
    if (pipe2(sigpipe, O_CLOEXEC | O_NONBLOCK) != 0) _exit(255);
    signal_write_fd = sigpipe[1];
    int sock = shim_connect_supervisor();

    struct stream streams[3];
    memset(streams, 0, sizeof streams);
    for (int fd = 1; fd <= 2; fd++) {
        struct stream *s = &streams[fd];
        /* These are the caller's own open file descriptions. Writing directly preserves
           their identity, offsets and downstream ownership; each writer has its own
           blocking backpressure and credit accounting. */
        s->fd = fd; s->sock = sock;
        pthread_mutex_init(&s->mu, NULL); pthread_cond_init(&s->cond, NULL);
        if (pthread_create(&s->thread, NULL, writer_main, s) != 0) _exit(255);
        s->started = 1;
    }

    static char line[SHIM_FRAME_MAX + 1];
    size_t len = 0;
    char *id = NULL, *path = NULL, **argv = NULL, **env = NULL;
    int got_exit = 0, has_status = 0, has_signal = 0, has_error = 0;
    int status = 0, term_sig = 0; char *error = NULL;
    int clean = 1;

    for (;;) {
        fd_set rfds; FD_ZERO(&rfds); FD_SET(sock, &rfds); FD_SET(sigpipe[0], &rfds);
        int maxfd = sock > sigpipe[0] ? sock : sigpipe[0];
        if (select(maxfd + 1, &rfds, NULL, NULL, NULL) < 0) { if (errno == EINTR) continue; clean = 0; break; }
        if (FD_ISSET(sigpipe[0], &rfds)) {
            unsigned char sigs[64]; ssize_t n;
            while ((n = read(sigpipe[0], sigs, sizeof sigs)) > 0)
                for (ssize_t i = 0; i < n; i++)
                    if (id && sigs[i] < 64 && !ignored[sigs[i]]) send_signal(sock, id, sigs[i]);
        }
        if (FD_ISSET(sock, &rfds)) {
            unsigned char marker;
            ssize_t mr = read(sock, &marker, 1);
            if (mr == 0) break;
            if (mr < 0) { if (errno == EINTR) continue; clean = 0; break; }
            if (marker == 0) {
                unsigned char header[21];
                if (read_exact(sock, header, sizeof header) != 0) { clean = 0; break; }
                int fd = header[0];
                size_t size = (size_t)header[1] | ((size_t)header[2] << 8) | ((size_t)header[3] << 16) | ((size_t)header[4] << 24);
                if (fd < 1 || fd > 2 || size == 0 || size > SHIM_DATA_MAX) { clean = 0; break; }
                unsigned char *data = malloc(size);
                if (!data || read_exact(sock, data, size) != 0) { free(data); clean = 0; break; }
                if (id) {
                    int pushed = stream_push(&streams[fd], data, size);
                    if (pushed < 0) { free(data); clean = 0; break; }
                }
                free(data);
            } else if (marker == '{') {
                line[0] = '{';
                if (read_control_line(sock, line + 1, sizeof line - 1, &len) != 0) { clean = 0; break; }
                len = strlen(line);
                char *type = shim_field_string(line, len, "t");
                if (!type) { clean = 0; break; }
                if (!strcmp(type, "spawn")) {
                    id = shim_field_string(line, len, "id");
                    path = shim_field_string(line, len, "path");
                    argv = shim_string_array(line, len, "argv");
                    env = shim_string_array(line, len, "env");
                    if (!id || !path || !argv || !env) { clean = 0; free(type); break; }
                    for (size_t i = 0; i < sizeof forwarded / sizeof *forwarded; i++)
                        if (ignored[forwarded[i]]) signal(forwarded[i], SIG_IGN);
                    for (int fd = 1; fd <= 2; fd++) streams[fd].id = id;
                    const char *base = strrchr(path, '/'); base = base ? base + 1 : path;
                    char comm[16]; size_t cl = strlen(base); if (cl > 15) cl = 15; memcpy(comm, base, cl); comm[cl] = 0;
                    int cf = open("/proc/self/comm", O_WRONLY);
                    if (cf >= 0) { ssize_t ignored_write = write(cf, comm, cl); (void)ignored_write; close(cf); }
                } else if (!strcmp(type, "exit")) {
                    int found = 0;
                    status = shim_field_int(line, len, "status", &found); has_status = found;
                    term_sig = shim_field_int(line, len, "signal", &found); has_signal = found;
                    has_error = shim_field_is_string(line, len, "error");
                    if (has_error) error = shim_field_string(line, len, "error");
                    got_exit = 1;
                }
                free(type);
            } else { clean = 0; break; }
        }
        if (got_exit) break;
    }

    for (int fd = 1; fd <= 2; fd++) stream_finish(&streams[fd]);
    for (int fd = 1; fd <= 2; fd++) stream_join(&streams[fd]);

    if (!clean || !got_exit || !id) return 255;
    if (has_status) return status;
    if (has_signal) { reset_caught(); raise(term_sig); return 128 + term_sig; }
    if (has_error) {
        if (error) dprintf(2, "fabric-span: %s\n", error);
        reset_caught();
        sigaction(SIGPIPE, &old_pipe, NULL);
        execve(path, argv, env);
        if (errno == ENOENT) return 127;
        return 126;
    }
    return 0;
}
