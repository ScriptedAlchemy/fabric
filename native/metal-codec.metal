#include <metal_stdlib>
using namespace metal;

constant uint pageBytes = 65536, words = 16384, lanes = 256, raw = 0xffffffffu;
struct Sequence { uint start, length, distance, literalStart, position; };

uint extra(uint n) { return n < 15 ? 0 : 1 + (n - 15) / 255; }

void putExtra(device uchar *out, thread uint &position, uint n) {
    if (n < 15) return;
    n -= 15;
    while (n >= 255) { out[position++] = 255; n -= 255; }
    out[position++] = uchar(n);
}

// One group owns a page. Each lane finds the longest repeated-byte/word match in one tile.
// Touching runs with the same offset coalesce before emitting standard raw LZ4 sequences.
kernel void lz4_encode(device const uint *input [[buffer(0)]], device uint *output [[buffer(1)]],
                       uint page [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]]) {
    device const uint *srcWords = input + page * words;
    device const uchar *src = reinterpret_cast<device const uchar *>(srcWords);
    device uint *frame = output + page * (words + 1);
    device uchar *dst = reinterpret_cast<device uchar *>(frame + 1);
    threadgroup Sequence seq[lanes + 1];
    threadgroup uint bestStart[lanes], bestLength[lanes], bestDistance[lanes];
    threadgroup uint count, encoded;
    uint best = 0, start = 0, distance = 0, byteRun = 0, wordRun = 0;
    for (uint i = tid * 256; i < min((tid + 1) * 256, pageBytes - 5); ++i) {
        byteRun = i >= 1 && src[i] == src[i-1] ? byteRun + 1 : 0;
        wordRun = i >= 4 && src[i] == src[i-4] ? wordRun + 1 : 0;
        uint len = max(byteRun, wordRun);
        if (len > best && i + 1 - len <= pageBytes - 12) {
            best = len; start = i + 1 - len; distance = byteRun >= wordRun ? 1 : 4;
        }
    }
    bestStart[tid] = start; bestLength[tid] = best; bestDistance[tid] = distance;
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (tid == 0) {
        uint n = 0;
        for (uint i = 0; i < lanes; ++i) {
            if (bestLength[i] < 4) continue;
            if (n && seq[n-1].start + seq[n-1].length == bestStart[i] && seq[n-1].distance == bestDistance[i]) {
                seq[n-1].length += bestLength[i];
            } else {
                seq[n++] = {bestStart[i], bestLength[i], bestDistance[i], 0, 0};
            }
        }
        seq[n] = {pageBytes, 0, 0, 0, 0};
        uint previous = 0, pos = 0;
        for (uint i = 0; i <= n; ++i) {
            uint literals = seq[i].start - previous;
            seq[i].literalStart = previous;
            seq[i].position = pos;
            pos += 1 + extra(literals) + literals;
            if (i < n) pos += 2 + extra(seq[i].length - 4);
            previous = seq[i].start + seq[i].length;
        }
        count = n; encoded = pos < pageBytes ? pos : raw; frame[0] = encoded;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (encoded == raw) {
        for (uint i = tid; i < words; i += lanes) frame[1+i] = srcWords[i];
        return;
    }
    for (uint i = tid; i <= count; i += lanes) {
        Sequence s = seq[i];
        uint literalLen = s.start - s.literalStart;
        uint matchCode = s.length ? s.length - 4 : 0;
        uint pos = s.position;
        dst[pos++] = uchar((min(15u, literalLen) << 4) | min(15u, matchCode));
        putExtra(dst, pos, literalLen);
        for (uint j = s.literalStart; j < s.start; ++j) dst[pos++] = src[j];
        if (s.length) {
            dst[pos++] = uchar(s.distance); dst[pos++] = uchar(s.distance >> 8);
            putExtra(dst, pos, matchCode);
        }
    }
}

bool getLength(device const uchar *src, uint size, thread uint &pos, thread uint &len) {
    if (len < 15) return true;
    while (pos < size) {
        uint more = src[pos++];
        len += more;
        if (len > pageBytes) return false;
        if (more < 255) return true;
    }
    return false;
}

kernel void lz4_decode(device const uint *input [[buffer(0)]], device uint *output [[buffer(1)]],
                       device uint *valid [[buffer(2)]], uint page [[threadgroup_position_in_grid]],
                       uint tid [[thread_index_in_threadgroup]]) {
    device const uint *frame = input + page * (words + 1);
    device const uchar *src = reinterpret_cast<device const uchar *>(frame + 1);
    device uint *dstWords = output + page * words;
    device uchar *dst = reinterpret_cast<device uchar *>(dstWords);
    uint size = frame[0], pos = 0, written = 0;
    bool ok = false;
    if (size == raw) {
        for (uint i = tid; i < words; i += lanes) dstWords[i] = frame[1+i];
        ok = true;
    } else while (size < pageBytes && pos < size) {
        uint token = src[pos++], literals = token >> 4, match = token & 15;
        if (!getLength(src, size, pos, literals) || literals > size - pos || literals > pageBytes - written) break;
        for (uint i = tid; i < literals; i += lanes) dst[written+i] = src[pos+i];
        pos += literals; written += literals;
        if (pos == size) { ok = written == pageBytes && literals >= 5; break; }
        if (size - pos < 2 || written > pageBytes - 12) break;
        uint offset = uint(src[pos]) | (uint(src[pos+1]) << 8);
        pos += 2;
        if (offset == 0 || offset > written || !getLength(src, size, pos, match)) break;
        match += 4;
        if (match > pageBytes - 5 - written) break;
        // All lanes consume the prefix before the match. Modulo expands overlapping matches.
        threadgroup_barrier(mem_flags::mem_device);
        for (uint i = tid; i < match; i += lanes) dst[written+i] = dst[written-offset+(i % offset)];
        threadgroup_barrier(mem_flags::mem_device);
        written += match;
    }
    if (tid == 0) valid[page] = ok;
}
