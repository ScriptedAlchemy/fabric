#include <cuda.h>
#include <cuda_runtime.h>
#include <nvcomp/lz4.h>
#include <nvcomp/snappy.h>
#include <nvcomp/zstd.h>
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>
#include <vector>

// Linking the versioned runtime also works on a host without liblz4-dev.
extern "C" int LZ4_compress_default(const char*, char*, int, int);
extern "C" int LZ4_decompress_safe(const char*, char*, int, int);

#define CHECK(call) do { auto rc = (call); if (rc != 0) { \
  std::fprintf(stderr, "%s returned %d\n", #call, int(rc)); std::exit(1); } } while (0)

template <typename T> struct Shared {
  T* ptr = nullptr;
  explicit Shared(size_t count) {
    CHECK(cudaHostAlloc(&ptr, std::max(size_t(1), count) * sizeof(T), cudaHostAllocMapped));
    T* device = nullptr;
    CHECK(cudaHostGetDevicePointer(&device, ptr, 0));
    if (device != ptr) {
      std::fputs("Requires mapped host memory with unified addressing\n", stderr);
      std::exit(6);
    }
  }
  ~Shared() { cudaFreeHost(ptr); }
  Shared(const Shared&) = delete;
};

template <typename T> struct Device {
  T* ptr = nullptr;
  explicit Device(size_t count) { CHECK(cudaMalloc(&ptr, std::max(size_t(1), count) * sizeof(T))); }
  ~Device() { cudaFree(ptr); }
  Device(const Device&) = delete;
};

static double median(std::vector<double> samples) {
  std::sort(samples.begin(), samples.end());
  return samples[samples.size() / 2];
}

template <class E, class D, class B, class CT, class DT, class C, class U>
struct Algorithm {
  const char* name;
  E enc;
  D dec;
  B bound;
  CT encTemp;
  DT decTemp;
  C compress;
  U decompress;
};

static void compare(size_t count, bool random, const auto& alg) {
  constexpr size_t page = 65536;
  auto enc = alg.enc;
  auto dec = alg.dec;
  size_t bound, encTemp, decTemp;
  CHECK(alg.bound(page, enc, &bound));
  CHECK(alg.encTemp(count, page, enc, &encTemp, count * page));
  CHECK(alg.decTemp(count, page, dec, &decTemp, count * page));
  size_t stride = (bound + 255) & ~size_t(255);
  Shared<char> source(count * page), packed(count * stride), dest(count * page);
  Shared<void*> src(count), compressed(count), dst(count);
  Shared<size_t> sizes(count), lengths(count), restored(count);
  Shared<nvcompStatus_t> status(count);
  Device<char> scratch(std::max(encTemp, decTemp)), deviceSource(count * page),
      devicePacked(count * stride), deviceDest(count * page);
  Device<void*> srcTable(count), encTable(count), dstTable(count);
  Device<size_t> sizeTable(count), encLengths(count), decLengths(count);
  Device<nvcompStatus_t> statuses(count);
  std::mt19937 rng(29);
  for (size_t i = 0; i < count * page; ++i)
    source.ptr[i] = random ? static_cast<char>(rng()) : static_cast<char>((i / 64) % 31);
  CHECK(cudaMemcpy(deviceSource.ptr, source.ptr, count * page, cudaMemcpyHostToDevice));
  for (const auto* codec : {"cpu", "cuda-mapped", "cuda-device"}) {
    bool gpu = std::strcmp(codec, "cpu") != 0;
    if (!gpu && std::strcmp(alg.name, "LZ4")) continue;
    bool resident = std::strcmp(codec, "cuda-device") == 0;
    for (size_t i = 0; i < count; ++i) {
      src.ptr[i] = (resident ? deviceSource.ptr : source.ptr) + i * page;
      compressed.ptr[i] = (resident ? devicePacked.ptr : packed.ptr) + i * stride;
      dst.ptr[i] = (resident ? deviceDest.ptr : dest.ptr) + i * page;
      sizes.ptr[i] = page;
    }
    CHECK(cudaMemcpy(srcTable.ptr, src.ptr, count * sizeof(void*), cudaMemcpyHostToDevice));
    CHECK(cudaMemcpy(encTable.ptr, compressed.ptr, count * sizeof(void*), cudaMemcpyHostToDevice));
    CHECK(cudaMemcpy(dstTable.ptr, dst.ptr, count * sizeof(void*), cudaMemcpyHostToDevice));
    CHECK(cudaMemcpy(sizeTable.ptr, sizes.ptr, count * sizeof(size_t), cudaMemcpyHostToDevice));
    std::vector<double> encode, decode;
    for (int iteration = -2; iteration < 31; ++iteration) {
      std::memset(dest.ptr, 0xff, count * page);
      if (resident) { CHECK(cudaMemset(deviceDest.ptr, 0xff, count * page)); CHECK(cudaDeviceSynchronize()); }
      const auto begin = std::chrono::steady_clock::now();
      if (gpu) {
        CHECK(alg.compress(srcTable.ptr, sizeTable.ptr, page, count, scratch.ptr, encTemp,
              encTable.ptr, encLengths.ptr, enc, statuses.ptr, nullptr));
        CHECK(cudaDeviceSynchronize());
      } else {
        for (size_t i = 0; i < count; ++i) {
          int length = LZ4_compress_default(static_cast<char*>(src.ptr[i]),
            static_cast<char*>(compressed.ptr[i]), page, bound);
          if (length <= 0) std::exit(2);
          lengths.ptr[i] = length;
        }
      }
      const auto middle = std::chrono::steady_clock::now();
      if (gpu) {
        CHECK(alg.decompress(encTable.ptr, encLengths.ptr, sizeTable.ptr, decLengths.ptr, count,
              scratch.ptr, decTemp, dstTable.ptr, dec, statuses.ptr, nullptr));
        CHECK(cudaDeviceSynchronize());
      } else {
        for (size_t i = 0; i < count; ++i)
          if (LZ4_decompress_safe(static_cast<char*>(compressed.ptr[i]),
              static_cast<char*>(dst.ptr[i]), lengths.ptr[i], page) != page) std::exit(3);
      }
      const auto end = std::chrono::steady_clock::now();
      if (resident) CHECK(cudaMemcpy(dest.ptr, deviceDest.ptr, count * page, cudaMemcpyDeviceToHost));
      if (gpu) {
        CHECK(cudaMemcpy(status.ptr, statuses.ptr, count * sizeof(nvcompStatus_t), cudaMemcpyDeviceToHost));
        CHECK(cudaMemcpy(restored.ptr, decLengths.ptr, count * sizeof(size_t), cudaMemcpyDeviceToHost));
        CHECK(cudaMemcpy(lengths.ptr, encLengths.ptr, count * sizeof(size_t), cudaMemcpyDeviceToHost));
      }
      if (gpu) for (size_t i = 0; i < count; ++i)
        if (status.ptr[i] != nvcompSuccess || restored.ptr[i] != page) std::exit(4);
      if (std::memcmp(source.ptr, dest.ptr, count * page)) std::exit(5);
      if (iteration >= 0) {
        encode.push_back(std::chrono::duration<double, std::micro>(middle - begin).count());
        decode.push_back(std::chrono::duration<double, std::micro>(end - middle).count());
      }
    }
    size_t bytes = 0;
    for (size_t i = 0; i < count; ++i) bytes += lengths.ptr[i];
    std::printf("%s,%s,%s,%zu,%zu,%.2f,%.2f\n", alg.name, codec,
      random ? "random" : "pattern", count, bytes, median(encode), median(decode));
  }
}

int main() {
  CHECK(cuInit(0));
  int mask;
  CHECK(cuDeviceGetAttribute(&mask, CU_DEVICE_ATTRIBUTE_MEM_DECOMPRESS_ALGORITHM_MASK, 0));
  std::fprintf(stderr, "Fixed-function decompression mask %d\n", mask);
  std::puts("algorithm,backend,contents,pages,compressedBytes,encodeUs,decodeUs");
#define NVCOMP_ALGORITHM(F) Algorithm{#F, nvcompBatched##F##CompressDefaultOpts, nvcompBatched##F##DecompressDefaultOpts, \
    nvcompBatched##F##CompressGetMaxOutputChunkSize, nvcompBatched##F##CompressGetTempSizeAsync, \
    nvcompBatched##F##DecompressGetTempSizeAsync, nvcompBatched##F##CompressAsync, nvcompBatched##F##DecompressAsync}
  for (size_t count : {1, 16, 64, 256}) {
    for (bool random : {false, true}) {
      compare(count, random, NVCOMP_ALGORITHM(LZ4));
      compare(count, random, NVCOMP_ALGORITHM(Snappy));
      compare(count, random, NVCOMP_ALGORITHM(Zstd));
    }
  }
}
