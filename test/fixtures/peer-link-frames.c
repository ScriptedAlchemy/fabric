#include "../../native/peer-link/engine.c"
#include <assert.h>
#include <stdlib.h>

static void check_frame(enum lane_class index, bool corrupt_body, bool corrupt_header, bool accepted)
{
    struct engine engine = { 0 };
    struct lane *lane = &engine.lanes[index];
    uint32_t size = index == lane_small ? 4096 : bulk_bytes;
    struct frame *frame = calloc(1, sizeof(*frame) + size);
    assert(frame);
    *frame = (struct frame){
        .seq = 1, .id = 1, .scope = 5, .handle = 7, .length = size, .requested = size,
        .op = op_read, .direction = reply,
    };
    memset(frame + 1, 0x53, size);
    lane->capacity = index == lane_small ? small_bytes : bulk_bytes;
    lane->receive[0].message = frame;
    lane->pending[0] = (struct pending){ .id = frame->id, .call = *frame };
    lane->cipher = EVP_CIPHER_CTX_new();
    assert(lane->cipher);
    memset(engine.key, 0x65, sizeof(engine.key));
    assert(tag(&engine, index, frame, frame->tag));
    if (corrupt_body) ((uint8_t *)(frame + 1))[0] ^= 1;
    if (corrupt_header) frame->service_ns ^= 1;
    assert(receive_frame(&engine, index, 0, sizeof(*frame) + size) == accepted);
    assert(lane->pending[0].received == accepted);
    EVP_CIPHER_CTX_free(lane->cipher);
    free(frame);
}

int main(void)
{
    check_frame(lane_small, false, false, true);
    check_frame(lane_small, true, false, false);
    check_frame(lane_bulk, false, false, true);
    check_frame(lane_bulk, false, true, false);
    check_frame(lane_bulk, true, false, true);
}
