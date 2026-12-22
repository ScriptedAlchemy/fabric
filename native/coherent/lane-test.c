/* Exercise the RoCEv2 lane between two processes.
 *   lane-test ADDRESS                 both ends on this host's own port
 *   lane-test listen ADDRESS PORT     one end of a two-host run
 *   lane-test connect ADDRESS PORT SOURCE
 * Exits 77 when no lane opens. */
#include "lane.c"

#include <assert.h>
#include <sys/wait.h>

enum { PAGE = 4096, ROUNDS = 20000, BURST = 4 * SLOTS };

static void wait_message(struct fabric_lane *lane, struct fabric_message *message)
{
    int got;
    while (!(got = fabric_lane_next(lane, message)))
        ;
    assert(got == 1);
}

static void send_message(struct fabric_lane *lane, uint32_t op, uint32_t page, const void *body, size_t length)
{
    int sent;
    while (!(sent = fabric_lane_send(lane, op, page, body, length)))
        ;
    assert(sent == 1);
}

static uint8_t pattern(uint32_t round) { return (uint8_t)(round * 31 + 7); }

static void check_page(const uint8_t *body, uint8_t value)
{
    for (size_t i = 0; i < PAGE; ++i)
        assert(body[i] == value);
}

static int run(int stream, bool first)
{
    struct fabric_lane *lane;
    assert(fabric_lane_open(&lane, stream, PAGE) == 0);
    if (!lane)
        return 77;
    uint8_t body[PAGE];
    struct fabric_message message;
    struct timespec start, end;
    clock_gettime(CLOCK_MONOTONIC, &start);
    /* A request and the page it asks for, as in a fault. */
    for (uint32_t round = 0; round < ROUNDS; ++round) {
        if (first) {
            send_message(lane, 1, round, NULL, 0);
            wait_message(lane, &message);
            assert(message.op == 2 && message.page == round && message.length == PAGE);
            assert(fabric_lane_take(lane, body) == 0);
            check_page(body, pattern(round));
        } else {
            wait_message(lane, &message);
            assert(message.op == 1 && message.page == round && !message.length && fabric_lane_take(lane, NULL) == 0);
            memset(body, pattern(round), PAGE);
            send_message(lane, 2, round, body, PAGE);
        }
    }
    clock_gettime(CLOCK_MONOTONIC, &end);
    if (first)
        printf("lane request and 4096-byte reply: %.2f us\n",
               ((double)(end.tv_sec - start.tv_sec) * 1e9 + (double)(end.tv_nsec - start.tv_nsec)) / ROUNDS / 1000);
    /* More pages than the receiver has slots while it is not looking. */
    if (first) {
        for (uint32_t page = 0; page < BURST; ++page) {
            memset(body, pattern(page), PAGE);
            send_message(lane, 3, page, body, PAGE);
        }
    } else {
        usleep(50000);
        for (uint32_t page = 0; page < BURST; ++page) {
            wait_message(lane, &message);
            assert(message.op == 3 && message.page == page && fabric_lane_take(lane, body) == 0);
            check_page(body, pattern(page));
        }
    }
    assert(fabric_lane_finish(lane) == 0);
    /* One changed bit on the wire must be refused, in the header or in the body. */
    for (size_t at = 0; at < HEADER + PAGE; at += HEADER + PAGE - 1) {
        if (first) {
            memset(body, 9, PAGE);
            send_message(lane, 4, 0, body, PAGE);
            assert(agree(stream, true) == 1);
        } else {
            while (!lane->waiting)
                assert(reap(lane) >= 0);
            receive_slot(lane, lane->arrived[lane->first].slot)[at] ^= 1;
            assert(fabric_lane_next(lane, &message) == 1);
            assert(fabric_lane_take(lane, body) == -1 && errno == EBADMSG);
            lane->first = (lane->first + 1) % SLOTS;
            --lane->waiting;
            assert(agree(stream, true) == 1);
        }
    }
    fabric_lane_close(lane);
    return 0;
}

static struct sockaddr_in endpoint(const char *address, const char *port)
{
    struct sockaddr_in at = {.sin_family = AF_INET, .sin_port = htons((uint16_t)atoi(port))};
    assert(inet_pton(AF_INET, address, &at.sin_addr) == 1);
    return at;
}

static int listener(const char *address, const char *port, struct sockaddr_in *at)
{
    *at = endpoint(address, port);
    socklen_t size = sizeof(*at);
    int fd = socket(AF_INET, SOCK_STREAM, 0), on = 1;
    assert(fd >= 0 && setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on)) == 0);
    assert(bind(fd, (struct sockaddr *)at, size) == 0 && listen(fd, 1) == 0);
    assert(getsockname(fd, (struct sockaddr *)at, &size) == 0);
    return fd;
}

static int dial(struct sockaddr_in to, const char *source)
{
    struct sockaddr_in from = endpoint(source, "0");
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    assert(fd >= 0 && bind(fd, (struct sockaddr *)&from, sizeof(from)) == 0);
    assert(connect(fd, (struct sockaddr *)&to, sizeof(to)) == 0);
    return fd;
}

int main(int argc, char **argv)
{
    struct sockaddr_in at;
    alarm(30);
    if (argc == 4 && !strcmp(argv[1], "listen"))
        return run(accept(listener(argv[2], argv[3], &at), NULL, NULL), false);
    if (argc == 5 && !strcmp(argv[1], "connect"))
        return run(dial(endpoint(argv[2], argv[3]), argv[4]), true);
    if (argc != 2)
        return 2;
    int waiting = listener(argv[1], "0", &at);
    pid_t child = fork();
    assert(child >= 0);
    if (!child)
        return run(dial(at, argv[1]), true);
    int status, result = run(accept(waiting, NULL, NULL), false);
    assert(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == result);
    return result;
}
