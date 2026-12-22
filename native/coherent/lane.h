#ifndef FABRIC_COHERENT_LANE_H
#define FABRIC_COHERENT_LANE_H

#include <stddef.h>
#include <stdint.h>

/* An ordered RoCEv2 message channel beside an authenticated stream. The stream delivers a one-time key for
 * each direction, and AES-256-GCM protects every message. One thread uses a lane. */
struct fabric_lane;
struct fabric_message {
    uint32_t op, page;
    size_t length;
};

/* Both members call this at the same point in the stream. Returns 0 with *out NULL when either cannot reach
 * the other over RoCEv2, and -1 when the stream fails. */
int fabric_lane_open(struct fabric_lane **out, int stream, size_t page_size);
/* Readable once a message or a send completion arrives after fabric_lane_arm. */
int fabric_lane_fd(const struct fabric_lane *lane);
int fabric_lane_arm(struct fabric_lane *lane);
/* Copies the message before it returns. Returns 1 when sent, 0 when every slot is in flight and -1 on failure. */
int fabric_lane_send(struct fabric_lane *lane, uint32_t op, uint32_t page, const void *body, size_t length);
/* Returns 1 with the next message, 0 when there is none and -1 on failure. The message is not authentic until
 * fabric_lane_take succeeds, which also writes its body. */
int fabric_lane_next(struct fabric_lane *lane, struct fabric_message *message);
int fabric_lane_take(struct fabric_lane *lane, void *body);
/* Wait for the peer to have every message, then for both members to stop using the lane. */
int fabric_lane_finish(struct fabric_lane *lane);
void fabric_lane_close(struct fabric_lane *lane);

#endif
