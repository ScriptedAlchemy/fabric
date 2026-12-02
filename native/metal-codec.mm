// Bench: xcrun clang++ -O3 -std=c++17 -fobjc-arc -framework Foundation -framework Metal -lcompression native/metal-codec.mm -o /tmp/metal-codec-bench
// /tmp/metal-codec-bench native/metal-codec.metal > results.csv
// Node: add -DMETAL_CODEC_ADDON -I<node_headers> -bundle -undefined dynamic_lookup and name the output metal-codec.node.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <compression.h>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <vector>

constexpr size_t page = 65536, stride = page + 4;
constexpr uint32_t raw = UINT32_MAX;
static void check(bool ok, const char *message) { if (!ok) throw std::runtime_error(message); }

struct MetalPages {
    id<MTLDevice> device;
    id<MTLCommandQueue> queue;
    id<MTLComputePipelineState> enc, dec;
    id<MTLBuffer> input, frames, output, valid;
    size_t capacity = 0;

    explicit MetalPages(NSString *value, bool sourceText = false) {
        device = MTLCreateSystemDefaultDevice();
        check(device && device.hasUnifiedMemory, "Requires a unified-memory Metal device");
        NSError *error = nil;
        auto source = sourceText ? value : [NSString stringWithContentsOfFile:value encoding:NSUTF8StringEncoding error:&error];
        check(source != nil, error.localizedDescription.UTF8String ?: "Could not read Metal source");
        auto lib = [device newLibraryWithSource:source options:nil error:&error];
        check(lib != nil, error.localizedDescription.UTF8String ?: "Could not compile Metal source");
        auto pipeline = [&](NSString *name) {
            auto result = [device newComputePipelineStateWithFunction:[lib newFunctionWithName:name] error:&error];
            check(result && result.maxTotalThreadsPerThreadgroup >= 256, error.localizedDescription.UTF8String ?: "Unsupported Metal pipeline");
            return result;
        };
        enc = pipeline(@"lz4_encode"); dec = pipeline(@"lz4_decode");
        queue = [device newCommandQueue];
        check(queue != nil, "Could not allocate Metal queue");
        reserve(1);
    }

    void reserve(size_t n) {
        check(n >= 1 && n <= 256, "Expected 1 through 256 pages per Metal dispatch");
        if (n <= capacity) return;
        auto alloc = [&](size_t len) {
            auto buffer = [device newBufferWithLength:len options:MTLResourceStorageModeShared];
            check(buffer != nil, "Shared Metal allocation failed");
            return buffer;
        };
        auto in = alloc(n * page), packed = alloc(n * stride), out = alloc(n * page), statuses = alloc(n * 4);
        input = in; frames = packed; output = out; valid = statuses; capacity = n;
    }
    uint8_t *src() { return static_cast<uint8_t *>(input.contents); }
    uint8_t *dst() { return static_cast<uint8_t *>(output.contents); }
    uint32_t *frame(size_t p) { return reinterpret_cast<uint32_t *>(static_cast<uint8_t *>(frames.contents) + p * stride); }

    double run(bool encode, size_t n) {
        auto cmd = [queue commandBuffer];
        auto encoder = [cmd computeCommandEncoder];
        [encoder setComputePipelineState:encode ? enc : dec];
        [encoder setBuffer:encode ? input : frames offset:0 atIndex:0];
        [encoder setBuffer:encode ? frames : output offset:0 atIndex:1];
        if (!encode) [encoder setBuffer:valid offset:0 atIndex:2];
        [encoder dispatchThreadgroups:MTLSizeMake(n, 1, 1) threadsPerThreadgroup:MTLSizeMake(256, 1, 1)];
        [encoder endEncoding]; [cmd commit]; [cmd waitUntilCompleted];
        check(cmd.status == MTLCommandBufferStatusCompleted, cmd.error.localizedDescription.UTF8String ?: "Metal dispatch failed");
        if (!encode) for (size_t p = 0; p < n; ++p)
            check(static_cast<const uint32_t *>(valid.contents)[p] == 1, "Invalid raw LZ4 page");
        return (cmd.GPUEndTime - cmd.GPUStartTime) * 1e6;
    }
};

#ifdef METAL_CODEC_ADDON
#include <node_api.h>
static void api(napi_status status) { check(status == napi_ok, "Invalid Metal codec argument or Node-API failure"); }

struct Call {
    napi_env env;
    napi_value self, args[2];
    size_t argc = 2;
    Call(napi_env env, napi_callback_info info) : env(env) { api(napi_get_cb_info(env, info, &argc, args, &self, nullptr)); }
    MetalPages *codec() {
        void *instance;
        api(napi_unwrap(env, self, &instance));
        check(instance, "Call on the Metal codec returned by open()");
        return static_cast<MetalPages *>(instance);
    }
    std::pair<void *, size_t> buffer(napi_value v) {
        bool ok; api(napi_is_buffer(env, v, &ok)); check(ok, "Expected a Node Buffer");
        void *ptr; size_t len; api(napi_get_buffer_info(env, v, &ptr, &len)); return {ptr, len};
    }
    napi_value copy(const void *src, size_t len) {
        napi_value result; api(napi_create_buffer_copy(env, len, src, nullptr, &result)); return result;
    }
};

template<bool encode, bool batch>
static napi_value processPages(napi_env env, napi_callback_info info) {
    @autoreleasepool { try {
        Call call(env, info);
        check(call.argc >= 1, "Missing page input");
        auto *ctx = call.codec();
        if constexpr (encode) {
            auto [ptr, len] = call.buffer(call.args[0]);
            check(len && len % page == 0 && (batch || len == page), "Expected complete 65536-byte pages");
            size_t n = len / page;
            ctx->reserve(n);
            memcpy(ctx->src(), ptr, len); ctx->run(true, n);
            napi_value result;
            if constexpr (batch) api(napi_create_array_with_length(env, n, &result));
            for (size_t i = 0; i < n; ++i) {
                auto *frame = ctx->frame(i);
                napi_value value;
                if (*frame == raw) api(napi_get_null(env, &value));
                else { check(*frame > 0 && *frame < page, "Invalid encoder length"); value = call.copy(frame + 1, *frame); }
                if constexpr (batch) api(napi_set_element(env, result, i, value)); else result = value;
            }
            return result;
        } else {
            uint32_t n = 1;
            if constexpr (batch) api(napi_get_array_length(env, call.args[0], &n));
            if (call.argc >= 2) {
                double size; api(napi_get_value_double(env, call.args[1], &size));
                check(size == page, "Only 65536-byte pages are supported");
            }
            ctx->reserve(n);
            for (uint32_t i = 0; i < n; ++i) {
                napi_value item = call.args[0];
                if constexpr (batch) api(napi_get_element(env, call.args[0], i, &item));
                auto [ptr, len] = call.buffer(item);
                check(len > 0 && (len < page || (batch && len == page)), "Invalid compressed page size");
                auto *frame = ctx->frame(i);
                *frame = len == page ? raw : uint32_t(len);
                memcpy(frame + 1, ptr, len);
            }
            ctx->run(false, n);
            return call.copy(ctx->dst(), page * n);
        }
    } catch (const std::exception &e) { napi_throw_error(env, nullptr, e.what()); return nullptr; } }
}

template<bool sourceText>
static napi_value openCodec(napi_env env, napi_callback_info info) {
    @autoreleasepool { try {
        Call call(env, info);
        check(call.argc == 1, "Expected Metal source text or a path");
        size_t len; api(napi_get_value_string_utf8(env, call.args[0], nullptr, 0, &len));
        std::vector<char> text(len + 1);
        api(napi_get_value_string_utf8(env, call.args[0], text.data(), text.size(), &len));
        auto value = [[NSString alloc] initWithBytes:text.data() length:len encoding:NSUTF8StringEncoding];
        auto ctx = std::make_unique<MetalPages>(value, sourceText);
        napi_value obj; api(napi_create_object(env, &obj));
        napi_property_descriptor methods[] = {
            {"encode", nullptr, processPages<true,false>, nullptr, nullptr, nullptr, napi_default, nullptr},
            {"decode", nullptr, processPages<false,false>, nullptr, nullptr, nullptr, napi_default, nullptr},
            {"encodePages", nullptr, processPages<true,true>, nullptr, nullptr, nullptr, napi_default, nullptr},
            {"decodePages", nullptr, processPages<false,true>, nullptr, nullptr, nullptr, napi_default, nullptr}
        };
        api(napi_define_properties(env, obj, 4, methods));
        api(napi_wrap(env, obj, ctx.get(), [](napi_env, void *p, void *) { delete static_cast<MetalPages *>(p); }, nullptr, nullptr));
        ctx.release(); return obj;
    } catch (const std::exception &e) { napi_throw_error(env, nullptr, e.what()); return nullptr; } }
}
NAPI_MODULE_INIT() {
    napi_property_descriptor methods[] = {
        {"open", nullptr, openCodec<false>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"openSource", nullptr, openCodec<true>, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    if (napi_define_properties(env, exports, 2, methods) != napi_ok) return nullptr;
    return exports;
}
#else
using Clock = std::chrono::steady_clock;
static double us(Clock::time_point start) { return std::chrono::duration<double, std::micro>(Clock::now() - start).count(); }

static void fill(uint8_t *out, size_t bytes, int entropy, uint32_t seed) {
    auto *words = reinterpret_cast<uint32_t *>(out);
    for (size_t i = 0; i < bytes / 4; ++i) {
        seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5;
        words[i] = entropy == 2 || (entropy == 1 && (seed & 15) == 0) || i % (page / 4) == 0 ? seed : 0;
    }
}

static void appleCpu(MetalPages &ctx, bool encode, size_t pages, uint8_t *scratch) {
    for (size_t i = 0; i < pages; ++i) {
        uint32_t *frame = ctx.frame(i);
        uint8_t *payload = reinterpret_cast<uint8_t *>(frame + 1);
        if (encode) {
            auto src = ctx.src() + i * page;
            size_t n = compression_encode_buffer(payload, page - 1, src, page, scratch, COMPRESSION_LZ4_RAW);
            *frame = n ? uint32_t(n) : raw;
            if (!n) memcpy(payload, src, page);
        } else {
            auto dst = ctx.dst() + i * page;
            if (*frame == raw) memcpy(dst, payload, page);
            else check(compression_decode_buffer(dst, page, payload, *frame, scratch, COMPRESSION_LZ4_RAW) == page,
                       "Apple LZ4 decoder returned wrong byte count");
        }
    }
}

int main(int argc, char **argv) {
    @autoreleasepool { try {
        check(argc == 2, "Expected path to metal-codec.metal");
        MetalPages ctx(@(argv[1]));
        std::vector<uint8_t> encScratch(compression_encode_scratch_buffer_size(COMPRESSION_LZ4_RAW));
        std::vector<uint8_t> decScratch(compression_decode_scratch_buffer_size(COMPRESSION_LZ4_RAW));
        fprintf(stderr, "%s, shared Metal buffers, 65536-byte pages, single CPU thread\n", ctx.device.name.UTF8String);
        puts("rep,pages,data,codec,encode_us,decode_us,gpu_encode_us,gpu_decode_us,frame_bytes,raw_pages,verified");
        const char *data[] = {"one-word", "sparse-1in16", "pseudorandom"};
        for (size_t n : {1, 16, 256}) @autoreleasepool {
            ctx.reserve(n);
            for (int rep = -1; rep < 9; ++rep) for (int d = 0; d < 3; ++d) {
                int entropy = (d + rep + 1) % 3;
                fill(ctx.src(), n * page, entropy, uint32_t(5372 + rep));
                for (int c = 0; c < 2; ++c) @autoreleasepool {
                    bool metal = (c + rep + 1) % 2 == 0;
                    double gpuEnc = 0, gpuDec = 0;
                    auto start = Clock::now();
                    if (metal) gpuEnc = ctx.run(true, n); else appleCpu(ctx, true, n, encScratch.data());
                    double enc = us(start);
                    memset(ctx.dst(), 0xa5, n * page);
                    start = Clock::now();
                    if (metal) gpuDec = ctx.run(false, n); else appleCpu(ctx, false, n, decScratch.data());
                    double dec = us(start);
                    check(memcmp(ctx.src(), ctx.dst(), n * page) == 0, "Decoded bytes differ");
                    memset(ctx.dst(), 0x5a, n * page);
                    if (metal) appleCpu(ctx, false, n, decScratch.data()); else ctx.run(false, n);
                    check(memcmp(ctx.src(), ctx.dst(), n * page) == 0, "Cross-decoded bytes differ");
                    size_t bytes = 0, rawCount = 0;
                    for (size_t i = 0; i < n; ++i) {
                        uint32_t payload = *ctx.frame(i);
                        rawCount += payload == raw;
                        bytes += 4 + (payload == raw ? page : payload);
                    }
                    check(rawCount == (entropy == 2 ? n : 0), "Unexpected raw fallback");
                    if (rep >= 0) printf("%d,%zu,%s,%s,%.3f,%.3f,%.3f,%.3f,%zu,%zu,1\n",
                        rep, n, data[entropy], metal ? "metal-lz4" : "apple-cpu-lz4", enc, dec, gpuEnc, gpuDec, bytes, rawCount);
                }
            }
        }
    } catch (const std::exception &e) { fprintf(stderr, "%s\n", e.what()); return 1; } }
    return 0;
}
#endif
