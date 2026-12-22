/* Carry one program's standard streams over the coherent guest's serial line.
 *
 * Each record is a type byte, a 16-bit little-endian length and that many bytes. An empty
 * INPUT record is end of file. EXIT carries the program's status and is the last record. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

enum { INPUT = 0, OUTPUT = 1, DIAGNOSTIC = 2, EXIT = 3, HEADER = 3, PAYLOAD = 4096 };
static int serial, input[2], output[2], diagnostic[2];
static pthread_mutex_t line = PTHREAD_MUTEX_INITIALIZER;

static void die(const char *what)
{
    perror(what);
    exit(125);
}

static int write_all(int fd, const uint8_t *bytes, size_t size)
{
    while (size) {
        ssize_t n = write(fd, bytes, size);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return -1;
        bytes += n;
        size -= (size_t)n;
    }
    return 0;
}

static void read_all(uint8_t *bytes, size_t size)
{
    while (size) {
        ssize_t n = read(serial, bytes, size);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            die("read session line");
        bytes += n;
        size -= (size_t)n;
    }
}

static void record(uint8_t type, const uint8_t *bytes, size_t size)
{
    uint8_t header[HEADER] = {type, (uint8_t)size, (uint8_t)(size >> 8)};
    pthread_mutex_lock(&line);
    if (write_all(serial, header, HEADER) || write_all(serial, bytes, size))
        die("write session line");
    pthread_mutex_unlock(&line);
}

static void *receive(void *unused)
{
    (void)unused;
    uint8_t header[HEADER], bytes[PAYLOAD];
    int open = 1;
    for (;;) {
        read_all(header, HEADER);
        size_t size = header[1] | (size_t)header[2] << 8;
        if (header[0] != INPUT || size > PAYLOAD) {
            fprintf(stderr, "invalid session record\n");
            exit(125);
        }
        read_all(bytes, size);
        /* The program can exit with input still on the line. Its status is what counts. */
        if (open && (!size || write_all(input[1], bytes, size))) {
            close(input[1]);
            open = 0;
        }
    }
    return NULL;
}

struct source { int fd; uint8_t type; };

static void *forward(void *arg)
{
    const struct source *from = arg;
    uint8_t bytes[PAYLOAD];
    for (;;) {
        ssize_t n = read(from->fd, bytes, sizeof(bytes));
        if (n < 0 && errno == EINTR)
            continue;
        if (n < 0)
            die("read program output");
        if (!n)
            return NULL;
        record(from->type, bytes, (size_t)n);
    }
}

int main(int argc, char **argv)
{
    if (argc < 3) {
        fprintf(stderr, "usage: %s TTY PROGRAM [ARG...]\n", argv[0]);
        return 2;
    }
    serial = open(argv[1], O_RDWR | O_NOCTTY | O_CLOEXEC);
    struct termios mode;
    if (serial < 0 || tcgetattr(serial, &mode))
        die("open session line");
    cfmakeraw(&mode);
    /* The driver then stops draining the receive FIFO while the line discipline is full. */
    mode.c_cflag |= CRTSCTS | CLOCAL;
    if (tcsetattr(serial, TCSANOW, &mode))
        die("configure session line");
    if (pipe2(input, O_CLOEXEC) || pipe2(output, O_CLOEXEC) || pipe2(diagnostic, O_CLOEXEC))
        die("open program streams");
    pid_t child = fork();
    if (child < 0)
        die("start program");
    if (!child) {
        if (dup2(input[0], 0) < 0 || dup2(output[1], 1) < 0 || dup2(diagnostic[1], 2) < 0)
            _exit(125);
        cpu_set_t all;
        memset(&all, 0xff, sizeof(all));
        if (sched_setaffinity(0, sizeof(all), &all))
            _exit(125);
        execv(argv[2], argv + 2);
        _exit(127);
    }
    close(input[0]);
    close(output[1]);
    close(diagnostic[1]);
    signal(SIGPIPE, SIG_IGN);
    /* The line's registers live on the primary, so another host would pay a round trip a byte. */
    cpu_set_t first;
    CPU_ZERO(&first);
    CPU_SET(0, &first);
    if (sched_setaffinity(0, sizeof(first), &first))
        die("pin session line");
    struct source out = {output[0], OUTPUT}, err = {diagnostic[0], DIAGNOSTIC};
    pthread_t reader, streams[2];
    if (pthread_create(&reader, NULL, receive, NULL) || pthread_create(&streams[0], NULL, forward, &out) ||
        pthread_create(&streams[1], NULL, forward, &err))
        die("start session threads");
    pthread_join(streams[0], NULL);
    pthread_join(streams[1], NULL);
    int status;
    while (waitpid(child, &status, 0) < 0)
        if (errno != EINTR)
            die("wait for program");
    uint8_t code = WIFEXITED(status) ? (uint8_t)WEXITSTATUS(status) : (uint8_t)(128 + WTERMSIG(status));
    record(EXIT, &code, 1);
    if (tcdrain(serial))
        die("drain session line");
    return code;
}
