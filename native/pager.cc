#include <node.h>
#include <node_buffer.h>
#include <v8-wasm.h>

#include <arpa/inet.h>
#include <dlfcn.h>
#ifdef __APPLE__
#include <compression.h>
#include <libkern/OSByteOrder.h>
#include <mach/mach.h>
#include <mach/mach_vm.h>
#include <signal.h>
#include <sys/ucontext.h>
#include <unordered_map>
#define htobe64 OSSwapHostToBigInt64
#define be64toh OSSwapBigToHostInt64
#else
#include <endian.h>
#include <linux/userfaultfd.h>
#include <sys/eventfd.h>
#endif
#include <fcntl.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <climits>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <unordered_map>
#include <random>
#include <stdexcept>
#include <system_error>
#include <thread>
#include <uv.h>
#include <vector>

#include "pager-model.h"
#include "wire.h"

namespace {
using namespace v8;
using Bytes = std::vector<uint8_t>;

void check(bool ok, const char* operation) {
  if (!ok) throw std::system_error(errno, std::generic_category(), operation);
}
void require(bool ok, const char* reason) {
  if (!ok) throw std::runtime_error(reason);
}

class FD {
 public:
  explicit FD(int fd) : value(fd) { check(fd >= 0, "open pager descriptor"); }
  ~FD() { reset(); }
  FD(const FD&) = delete;
  operator int() const { return value; }
  void reset() { if (value >= 0) { close(value); value = -1; } }
 private:
  int value;
};

#ifdef __APPLE__
#include "darwin-faults.h"
constexpr size_t fabricPageSize = 65536;
class ControlPipe {
  int pair[2];
 public:
  ControlPipe() { check(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair) == 0, "open pager control"); }
  ~ControlPipe() { reset(); }
  operator int() const { return pair[0]; }
  int writer() const { return pair[1]; }
  void reset() { for (auto& fd : pair) if (fd >= 0) { close(fd); fd = -1; } }
};
#else
const size_t fabricPageSize = sysconf(_SC_PAGESIZE);
#endif

enum Op : uint32_t {
  HELLO = 0x554b4602, HELLO_LZ4 = 0x554b4603, WANT_READ = 1, WANT_WRITE, GRANT_READ, GRANT_WRITE,
  UPGRADE, SATISFIED, RECALL_READ, RECALL_WRITE, INVALIDATE, RETURN_READ,
  RETURN_WRITE, INVALIDATED, QUIESCED
};
enum class OwnershipMode { Off, Observe, Predict };
enum Owner : uint8_t { PRIMARY, SECONDARY, SHARED };
enum Access : uint8_t { NONE, READ, WRITE };
struct State {
  std::atomic<Owner> owner{PRIMARY};
  Access local = NONE, remote = NONE;
  Op recall = HELLO;
  bool waiting = false, speculative = false;
  uint8_t writeCooldown = 0;
  int8_t upgradeScore = 0;
  bool observingUpgrade = false, auditUpgrade = false;
  // When this host last took exclusive ownership from its peer, and whether a
  // request to give it up is waiting out the hold.
  uint64_t acquired = 0;
  bool held = false;
  // Adaptive hold: when this host last gave the page up, and the hold this
  // page has earned, in microseconds.
  uint64_t surrendered = 0;
  uint16_t holdUs = 0;
};
struct PageProfile {
  std::atomic<uint32_t> reads{0}, writes{0};
  uint64_t started = 0;
  Access desired = NONE;
  uint8_t context = 0;
  bool upgrade = false;
  uint64_t faultEpoch = 0, firstFaultBucket = 0;
};
constexpr size_t faultBucketBytes = 4;
struct FaultBucket {
  uint32_t reads = 0, writes = 0, fetches = 0;
};
struct FaultOffsets {
  std::unordered_map<uint64_t, FaultBucket> buckets;
  uint64_t dropped = 0, unattributedFetches = 0;

  void record(uint64_t bucket, Access access) {
    auto it = buckets.find(bucket);
    if (it == buckets.end()) {
      if (buckets.size() >= 262144) { ++dropped; return; }
      it = buckets.try_emplace(bucket).first;
    }
    ++(access == READ ? it->second.reads : it->second.writes);
  }
};
struct OwnershipObservation {
  uint8_t context = 0;
  float probability = 0;
  int8_t score = 0;
  bool earlyExclusive = false, timingAuditUpgrade = false;
};

struct Header { uint32_t op, page; };
constexpr uint32_t COMPRESSED = 1u << 31;

bool carriesPage(Op op) {
  return op == GRANT_READ || op == GRANT_WRITE || op == RETURN_READ || op == RETURN_WRITE;
}

// The raw protocol needs no codec installation. Both LZ4 entry points use the
// stable liblz4.so.1 block API (source, destination, input size, output size).
class Lz4 {
  using Block = int (*)(const char*, char*, int, int);
#ifdef __APPLE__
 public:
  static int compress(const char* src, char* dst, int input, int capacity) {
    return compression_encode_buffer(reinterpret_cast<uint8_t*>(dst), capacity,
      reinterpret_cast<const uint8_t*>(src), input, nullptr, COMPRESSION_LZ4_RAW);
  }
  static int decompress(const char* src, char* dst, int input, int capacity) {
    return compression_decode_buffer(reinterpret_cast<uint8_t*>(dst), capacity,
      reinterpret_cast<const uint8_t*>(src), input, nullptr, COMPRESSION_LZ4_RAW);
  }
#else
  void* library = dlopen("liblz4.so.1", RTLD_NOW | RTLD_LOCAL);
 public:
  Block compress = nullptr, decompress = nullptr;
  Lz4() {
    require(library, "compression requires liblz4.so.1");
    compress = reinterpret_cast<Block>(dlsym(library, "LZ4_compress_default"));
    decompress = reinterpret_cast<Block>(dlsym(library, "LZ4_decompress_safe"));
    if (!compress || !decompress) {
      dlclose(library);
      throw std::runtime_error("liblz4.so.1 lacks the required block API");
    }
  }
  ~Lz4() { dlclose(library); }
#endif
};

struct PayloadStats {
  std::atomic<uint64_t> raw{0}, compressed{0}, wireBytes{0};
  void complete(bool encoded, size_t bytes) {
    (encoded ? compressed : raw).fetch_add(1, std::memory_order_relaxed);
    wireBytes.fetch_add(bytes, std::memory_order_relaxed);
  }
};

class Pager;
struct Closing {
  uv_async_t handle{};
  Pager* pager;
  Isolate* isolate;
  Global<Context> context;
  Global<Promise::Resolver> resolver;
  void close() {
    pager = nullptr;
    context.Reset();
    resolver.Reset();
    uv_close(reinterpret_cast<uv_handle_t*>(&handle), [](uv_handle_t* closed) {
      delete static_cast<Closing*>(closed->data);
    });
  }
};

class Pager {
 public:
  std::shared_ptr<BackingStore> backing;
  std::shared_ptr<Wire> wire;
  const std::string transport;
  Global<External> callbackData;
#ifdef __APPLE__
  std::unique_ptr<DarwinFaults> darwin;
  ControlPipe control;
#else
  FD uffd, control;
#endif
  const size_t pageSize, length;
  uint8_t* const base;
  const bool primary;
  std::atomic<uint64_t> sent{0}, received{0}, invalidations{0};
  PayloadStats outgoing, incoming;
  std::atomic<bool> compressionNegotiated{false};

  std::atomic<uint64_t> prefetched{0}, waitNs{0}, waited{0}, holds{0};
  std::atomic<unsigned> windowPeak{0}, windowInFlightPeak{0};
  std::atomic<uint64_t> windowIssued{0}, windowResets{0};
  std::atomic<unsigned> inFlight{0};
  std::atomic<uint64_t> ownershipPredictions{0}, ownershipAuditsSelected{0}, ownershipAudited{0}, ownershipCorrect{0};
  std::atomic<uint64_t> ownershipMlObserved{0}, ownershipMlEvaluated{0};
  std::atomic<double> ownershipMlBrierSum{0};
  std::atomic<uint64_t> auditedUpgrades{0}, auditedUpgradeNs{0}, earlyReadRecalls{0}, earlyWriteRecalls{0};
  uint64_t initialTrainingCount = 0;
  std::array<float, OwnershipLogistic::count> initialWeights{};
  uint32_t modelRestored = 0;
  std::atomic<uint64_t> grantSamples{0}, costChangedDecisions{0};
  std::vector<PageProfile> profile;
  bool exactFaultAddress = true;
  std::atomic<bool> profileOffsets{false};
  std::mutex offsetMutex;
  uint64_t faultEpoch = 0;
  FaultOffsets offsets;
  Pager(std::shared_ptr<BackingStore> memory, std::shared_ptr<Wire> link, bool primary, bool ahead, bool measure,
        bool compress, unsigned maxReadAhead, OwnershipMode ownership,
        std::optional<std::span<const uint8_t>> seed, int pollUs, unsigned holdUs, bool adaptive, bool latencyAware)
      : backing(std::move(memory)), wire(std::move(link)), transport(wire->kind()),
#ifndef __APPLE__
        uffd(syscall(SYS_userfaultfd, UFFD_USER_MODE_ONLY | O_NONBLOCK | O_CLOEXEC)),
        control(eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC)),
#endif
        pageSize(fabricPageSize), length(backing->ByteLength()),
        base(static_cast<uint8_t*>(backing->Data())), primary(primary),
        profile(measure || ownership != OwnershipMode::Off ? length / pageSize : 0), pages(length / pageSize),
        ownershipModel(ownership != OwnershipMode::Off), speculate(ownership == OwnershipMode::Predict),
        ahead(ahead), observations(ownershipModel ? pages.size() : 0),
        windowLimit(ahead ? maxReadAhead : 2), zero(pageSize),
        codec(compress ? std::make_unique<Lz4>() : nullptr), decoded(compress ? pageSize : 0) {
    require(!compress || (pageSize > sizeof(uint32_t) + 1 && pageSize <= INT_MAX), "unsupported LZ4 page size");
    require(length && length % pageSize == 0 &&
                reinterpret_cast<uintptr_t>(base) % sysconf(_SC_PAGESIZE) == 0 &&
                pages.size() <= UINT32_MAX, "unaligned or oversized Wasm memory");
    require(backing->IsShared() && backing->MaxByteLength() == length,
            "pager requires fixed-size shared Wasm memory");
    if (speculate) auditRandom.seed(std::random_device{}());
    if (seed) modelRestored = PagerModelFormat::restore(*seed, ownershipModel,
        pageSize, pages.size(), [this](uint32_t page, int8_t score) { pages[page].upgradeScore = score; },
        ownershipModel ? &logistic : nullptr, nullptr);
    initialTrainingCount = logistic.trainingCount;
    initialWeights = logistic.weights;

    pollNs = uint64_t(pollUs < 0 ? wire->defaultPollUs() : unsigned(pollUs)) * 1000;
    holdNs = uint64_t(holdUs) * 1000;
    adaptiveHold = adaptive;
    useLatency = latencyAware;
    direct = !strcmp(wire->kind(), "rdma-direct");

#ifdef __APPLE__
    darwin = std::make_unique<DarwinFaults>(base, length, pageSize, primary);
#else
    auto closeFile = [](FILE* file) { fclose(file); };
    std::unique_ptr<FILE, decltype(closeFile)> maps(fopen("/proc/self/maps", "r"), closeFile);
    check(maps != nullptr, "open /proc/self/maps");
    char line[1024];
    uintptr_t start, end, addressInt = reinterpret_cast<uintptr_t>(base);
    unsigned long inode;
    char perms[5];
    bool anonymous = false;
    while (fgets(line, sizeof(line), maps.get())) {
      if (sscanf(line, "%lx-%lx %4s %*x %*s %lu", &start, &end, perms, &inode) == 4 &&
          start <= addressInt && addressInt + length <= end && !strcmp(perms, "rw-p") && !inode) {
        anonymous = true;
        break;
      }
    }
    require(anonymous, "Wasm memory must occupy a private anonymous RW Linux mapping");
    uffdio_api api{};
    api.api = UFFD_API;
    api.features = UFFD_FEATURE_PAGEFAULT_FLAG_WP;
    exactFaultAddress = false;
#ifdef UFFD_FEATURE_EXACT_ADDRESS
    api.features |= UFFD_FEATURE_EXACT_ADDRESS;
    int apiResult = ioctl(uffd, UFFDIO_API, &api);
    if (apiResult == 0) exactFaultAddress = (api.features & UFFD_FEATURE_EXACT_ADDRESS) != 0;
    else {
      check(errno == EINVAL, "UFFDIO_API");
      api = {};
      api.api = UFFD_API;
      api.features = UFFD_FEATURE_PAGEFAULT_FLAG_WP;
      check(ioctl(uffd, UFFDIO_API, &api) == 0, "UFFDIO_API");
    }
#else
    check(ioctl(uffd, UFFDIO_API, &api) == 0, "UFFDIO_API");
#endif
    uffdio_register reg{};
    reg.range = {addressInt, length};
    reg.mode = UFFDIO_REGISTER_MODE_MISSING | UFFDIO_REGISTER_MODE_WP;
    check(ioctl(uffd, UFFDIO_REGISTER, &reg) == 0, "UFFDIO_REGISTER");
    uint64_t needed = (1ull << _UFFDIO_COPY) | (1ull << _UFFDIO_WAKE) |
                      (1ull << _UFFDIO_WRITEPROTECT);
    require((reg.ioctls & needed) == needed, "missing userfaultfd operations");
    // A secondary may already have read the engine's demand-zero pages.
    if (!primary) check(madvise(base, length, MADV_DONTNEED) == 0, "discard fresh secondary");

#endif
    uint64_t hello[3] = {htobe64(pageSize), htobe64(length), htobe64(primary)};
    queue(compress ? HELLO_LZ4 : HELLO, 0, hello, sizeof(hello));
  }

  unsigned pollMicroseconds() const { return pollNs / 1000; }

  void start() {
    thread = std::thread([this] {
      try {
        run();
#ifdef __APPLE__
        darwin.reset();
#endif
        if (!stopping.load()) uv_async_send(&closing->handle);
      }
      catch (const std::exception& e) {
        fprintf(stderr, "Unkernel fabric pager: %s\n", e.what());
        // Returning from a failed pager could unblock a guest into demand-zero memory.
        _exit(75);
      }
    });
  }

  Local<Promise> finish(Isolate* i, Local<Context> ctx) {
    if (finishRequested.load())
      return closePromise.Get(i);
    auto resolver = Promise::Resolver::New(ctx).ToLocalChecked();
    auto work = std::make_unique<Closing>();
    work->pager = this;
    work->isolate = i;
    work->context.Reset(i, ctx);
    work->resolver.Reset(i, resolver);
    int rc = uv_async_init(node::GetCurrentEventLoop(i), &work->handle, [](uv_async_t* h) {
      auto* w = static_cast<Closing*>(h->data);
      auto* p = w->pager;
      if (!p) return;  // Environment cleanup cancelled a queued notification.
      HandleScope scope(w->isolate);
      auto c = w->context.Get(w->isolate);
      Context::Scope entered(c);
      node::CallbackScope callback(w->isolate, w->resolver.Get(w->isolate), {0, 0});
      // The peer handshake has finished. Join before dropping anything the
      // pager thread used, and release guest RAM before close() resolves.
      p->releaseResources();
      p->closing = nullptr;
      w->pager = nullptr;
      // Any escaped method keeps the shared External alive. Only after close
      // may GC free the remaining profile/model state without stopping a guest.
      p->callbackData.SetWeak(p, [](const WeakCallbackInfo<Pager>& info) {
        info.GetParameter()->callbackData.Reset();
        info.SetSecondPassCallback([](const WeakCallbackInfo<Pager>& info) {
          auto* p = info.GetParameter();
          node::RemoveEnvironmentCleanupHook(info.GetIsolate(), cleanup, p);
          delete p;
        });
      }, WeakCallbackType::kParameter);
      w->resolver.Get(w->isolate)->Resolve(c, Undefined(w->isolate)).Check();
      w->close();
    });
    require(rc == 0, "failed to register close callback");
    work->handle.data = work.get();
    closing = work.release();
    closePromise.Reset(i, resolver->GetPromise());
    finishRequested.store(true);
    wakeControl();
    return resolver->GetPromise();
  }

  std::vector<int8_t> residency() const {
    require(backing != nullptr, "pager is closed");
    constexpr size_t region = 65536;
    require(primary && region % pageSize == 0,
            "residency hints need a primary with paging granules dividing 64 KiB");
#ifdef __APPLE__
    size_t hostStride = pageSize / sysconf(_SC_PAGESIZE);
    std::vector<char> resident(pages.size() * hostStride);
#else
    size_t hostStride = 1;
    std::vector<unsigned char> resident(pages.size());
#endif
    check(mincore(base, length, resident.data()) == 0, "sample page residency");
    const size_t stride = region / pageSize;
    std::vector<int8_t> result((pages.size() + stride - 1) / stride);
    for (size_t i = 0; i < pages.size(); ++i) {
      const auto owner = pages[i].owner.load(std::memory_order_relaxed);
      if (owner == SECONDARY) ++result[i / stride];
      else if (owner == PRIMARY) {
        for (size_t j = 0; j < hostStride; ++j) {
          if (resident[i * hostStride + j] & 1) {
            --result[i / stride];
            break;
          }
        }
      }
    }
    for (auto& vote : result) vote = (vote > 0) - (vote < 0);
    return result;
  }

  Bytes exportModel() {
    require(ownershipModel, "Enable logistic ownership before saving weights");
    std::lock_guard guard(modelMutex);
    return PagerModelFormat::save(pageSize, pages.size(),
                                 [this](uint32_t page) { return pages[page].upgradeScore; },
                                 logistic);
  }
  // The weights now, or as this pager started (restored or zero).
  auto ownershipWeights(bool atAttach) {
    std::lock_guard guard(modelMutex);
    return atAttach ? initialWeights : logistic.weights;
  }

  void stop() {
    stopping.store(true);
    wakeControl();
    releaseResources();
    // No worker can queue another notification after join. Clear V8 handles
    // while the environment exists, and suppress any notification already queued.
    if (closing) { closing->close(); closing = nullptr; }
  }

  static void cleanup(void* data) {
    std::unique_ptr<Pager> p(static_cast<Pager*>(data));
    p->stop();
  }

  void releaseResources() {
    if (thread.joinable()) thread.join();
#ifdef __APPLE__
    darwin.reset();
#else
    // Closing userfaultfd unregisters its ranges before the backing can go away.
    uffd.reset();
#endif
    control.reset();
    wire.reset();
    backing.reset();
  }

 private:
  Closing* closing = nullptr;
  Global<Promise> closePromise;
  std::vector<State> pages;
  std::mutex modelMutex;
  std::atomic<bool> finishRequested{false};
  bool localFinished = false, peerFinished = false;
  void wakeControl() {
    uint64_t tick = 1;
#ifdef __APPLE__
    int fd = control.writer();
#else
    int fd = control;
#endif
    ssize_t ignored = write(fd, &tick, sizeof(tick));
    (void)ignored;
  }
  const bool ownershipModel, speculate, ahead;
  std::minstd_rand auditRandom;
  unsigned auditPosition = 0, auditSlot = 0;
  bool selectAudit() {
    if (auditPosition == 0) auditSlot = std::uniform_int_distribution<unsigned>(0, 3)(auditRandom);
    bool selected = auditPosition == auditSlot;
    auditPosition = (auditPosition + 1) % 4;
    return selected;
  }

  OwnershipLogistic logistic;
  std::vector<OwnershipObservation> observations;
  const unsigned windowLimit;
  unsigned window = 2;
  uint64_t windowEnd = 0, windowStart = 0;
  Bytes* readBatch = nullptr;
  uint64_t nextPage = UINT64_MAX;
  unsigned sequential = 0;
  Bytes zero, input;
  std::unique_ptr<Lz4> codec;
  Bytes decoded;
  std::deque<Bytes> output;
  size_t outOffset = 0;
  bool helloDone = false, tookFault = false;
  uint64_t pollNs = 0, holdNs = 0;
  bool adaptiveHold = false, useLatency = false, direct = false;
  unsigned activeDemands = 0;
  float recentGrantUs = 0;
  uint8_t context(const State& p, uint64_t now) const {
    unsigned cost = recentGrantUs < 100 ? 0 : recentGrantUs < 500 ? 1 : recentGrantUs < 2000 ? 2 : 3;
    return cost | (primary ? 4 : 0) | (p.surrendered && now - p.surrendered < bounceNs ? 8 : 0) |
           (activeDemands > 1 ? 16 : 0) | (direct ? 32 : 0);
  }
  static constexpr uint64_t bounceNs = 2'000'000;
  // Requests to surrender a page this host only just won. A contended page
  // otherwise changes hands on every write and neither host makes progress.
  struct Held { uint64_t due; Op op; uint32_t page; };
  std::vector<Held> held;

  // Record that this host won `p` exclusively. With an adaptive hold, a page
  // that comes straight back was taken too early: double its hold. A page
  // that stayed away has earned none: halve it. Uncontended pages reach zero
  // and are surrendered on request.
  void won(State& p) {
    p.acquired = nanos();
    if (!adaptiveHold) return;
    bool bounced = p.surrendered && p.acquired - p.surrendered < bounceNs;
    unsigned cap = holdNs / 1000;
    p.holdUs = bounced ? std::min(cap, std::max(25u, p.holdUs * 2u)) : p.holdUs / 2;
  }

  bool holding(State& p, Op op, uint32_t page) {
    uint64_t hold = adaptiveHold ? uint64_t(p.holdUs) * 1000 : holdNs;
    if (!hold || !p.acquired) return false;
    uint64_t due = p.acquired + hold;
    if (nanos() >= due) return false;
    if (!p.held) {
      p.held = true;
      held.push_back({due, op, page});
      ++holds;
    }
    return true;
  }

  // Serve the surrender requests whose hold has run out. True if any were.
  bool releaseHeld() {
    bool released = false;
    uint64_t now = nanos();
    for (size_t i = 0; i < held.size();) {
      if (held[i].due > now) { ++i; continue; }
      auto item = held[i];
      held[i] = held.back();
      held.pop_back();
      pages[item.page].held = false;
      pages[item.page].acquired = 0;
      pages[item.page].surrendered = now;
      if (primary) arbitrate(item.page);
      else onFrame(item.op, item.page, nullptr);
      released = true;
    }
    return released;
  }
  std::atomic<bool> stopping{false};
  std::thread thread;

  void queue(Op op, uint32_t page, const void* data = nullptr, size_t count = 0) {
    Header h{htonl(op), htonl(page)};
    if (readBatch && (op == WANT_READ || op == RECALL_READ)) {
      auto size = readBatch->size();
      readBatch->resize(size + sizeof(h));
      memcpy(readBatch->data() + size, &h, sizeof(h));
      return;
    }
    Bytes frame(sizeof(h) + count);
    if (compressionNegotiated.load(std::memory_order_relaxed) && carriesPage(op)) {
      // A zero result means the page does not fit more cheaply than a raw frame.
      int size = codec->compress(static_cast<const char*>(data),
          reinterpret_cast<char*>(frame.data() + sizeof(h) + sizeof(uint32_t)),
          static_cast<int>(count), static_cast<int>(count - sizeof(uint32_t) - 1));
      if (size > 0) {
        h.op = htonl(static_cast<uint32_t>(op) | COMPRESSED);
        uint32_t encoded = htonl(size);
        memcpy(frame.data(), &h, sizeof(h));
        memcpy(frame.data() + sizeof(h), &encoded, sizeof(encoded));
        frame.resize(sizeof(h) + sizeof(encoded) + size);
        output.push_back(std::move(frame));
        return;
      }
    }
    memcpy(frame.data(), &h, sizeof(h));
    if (count) memcpy(frame.data() + sizeof(h), data, count);
    output.push_back(std::move(frame));
  }

#ifdef __APPLE__
  struct Range { uintptr_t start; size_t length; };
  Range range(uint32_t page) const { return {reinterpret_cast<uintptr_t>(base) + size_t(page) * pageSize, pageSize}; }
  void wake(uint32_t page) { darwin->wake(page); }
  void install(uint32_t page, const uint8_t* data, bool readOnly, bool mayExist = false) {
    if (mayExist) wake(page); // The primary mapping is demand-zero until first written.
    else darwin->install(page, data, readOnly);
  }
  void protect(uint32_t page, bool readOnly) {
    darwin->protect(page, readOnly ? PROT_READ : PROT_READ | PROT_WRITE);
  }
#else
  uffdio_range range(uint32_t page) const {
    return {reinterpret_cast<uintptr_t>(base + size_t(page) * pageSize), pageSize};
  }

  void wake(uint32_t page) {
    auto r = range(page);
    check(ioctl(uffd, UFFDIO_WAKE, &r) == 0, "wake page");
  }

  void install(uint32_t page, const uint8_t* data, bool readOnly, bool mayExist = false) {
    uffdio_copy copy{};
    copy.dst = range(page).start;
    copy.len = pageSize;
    copy.src = reinterpret_cast<uintptr_t>(data);
    copy.mode = readOnly ? UFFDIO_COPY_MODE_WP : 0;
    if (ioctl(uffd, UFFDIO_COPY, &copy) == -1) {
      check(mayExist && errno == EEXIST, "UFFDIO_COPY");
      wake(page);
    }
  }

  void protect(uint32_t page, bool readOnly) {
    uffdio_writeprotect wp{range(page), readOnly ? uint64_t(UFFDIO_WRITEPROTECT_MODE_WP) : 0};
    check(ioctl(uffd, UFFDIO_WRITEPROTECT, &wp) == 0, "change page protection");
  }

#endif
  void observeUpgrade(uint32_t page, bool wrote) {
    auto& p = pages[page];
    if (!p.observingUpgrade) return;
    const auto& observed = observations[page];
    double error = double(observed.probability) - double(wrote);
    ownershipMlBrierSum.fetch_add(error * error, std::memory_order_relaxed);
    ++ownershipMlEvaluated;
    logistic.train(page, observed.score, wrote, observed.context);
    p.upgradeScore = std::clamp(int(p.upgradeScore) + (wrote ? 1 : -2), -3, 5);
    if (p.auditUpgrade) {
      ++ownershipAudited;
      if (wrote) ++ownershipCorrect;
    }
    p.observingUpgrade = p.auditUpgrade = false;
  }

  void discard(uint32_t page) {
    observeUpgrade(page, false);
#ifdef __APPLE__
    darwin->discard(page);
#else
    auto r = range(page);
    check(madvise(reinterpret_cast<void*>(r.start), pageSize, MADV_DONTNEED) == 0, "revoke page");
    wake(page);
#endif
    ++invalidations;
  }

  void give(uint32_t page, Op reply, bool keepCopy) {
#ifndef __APPLE__
    // A newly booted primary owns its untouched, demand-zero pages as well.
    if (primary) {
      unsigned char resident;
      auto r = range(page);
      check(mincore(reinterpret_cast<void*>(r.start), pageSize, &resident) == 0, "query page before grant");
      if (!(resident & 1)) install(page, zero.data(), false, true);
    }
#endif
    protect(page, true);
    queue(reply, page, reinterpret_cast<void*>(range(page).start), pageSize);
    if (ownershipModel && observations[page].earlyExclusive) {
      (keepCopy ? earlyReadRecalls : earlyWriteRecalls).fetch_add(1, std::memory_order_relaxed);
      observations[page].earlyExclusive = false;
    }
    if (!keepCopy) discard(page);
    ++sent;
  }

  // Only the primary grants write access. A recall must be acknowledged before
  // it can change ownership or service a competing writer on the same page.
  void arbitrate(uint32_t page) {
    auto& p = pages[page];
    if (p.recall != HELLO) return;
    if (p.remote != NONE && p.owner == PRIMARY && holding(p, HELLO, page)) {
      // Granted by releaseHeld() once the hold runs out.
    } else if (p.remote != NONE) {
      bool write = p.remote == WRITE;
      if (p.owner == PRIMARY) {
        p.surrendered = nanos();
        give(page, write ? GRANT_WRITE : GRANT_READ, !write);
        p.owner.store(write ? SECONDARY : SHARED, std::memory_order_relaxed);
      } else if (p.owner == SHARED && write) {
        discard(page);
        queue(UPGRADE, page);
        p.owner.store(SECONDARY, std::memory_order_relaxed);
      } else queue(SATISFIED, page);
      p.remote = NONE;
    }
    if (p.local == NONE) return;
    if (p.owner == PRIMARY) {
      install(page, zero.data(), false, true);
      p.local = NONE;
    } else if (p.owner == SHARED && p.local == READ) {
      wake(page);
      p.local = NONE;
    } else {
      p.recall = p.owner == SHARED ? INVALIDATE : p.local == WRITE ? RECALL_WRITE : RECALL_READ;
      queue(p.recall, page);
    }
  }

  // Predictions use the ordinary read grant. Only a demand fault may request write access.
  bool prefetch(uint32_t page) {
    auto& p = pages[page];
    if (p.owner != (primary ? SECONDARY : PRIMARY) || p.waiting ||
        p.local != NONE || p.recall != HELLO || p.writeCooldown) return false;
    p.speculative = true;
    ++inFlight;
    ++prefetched;
    if (primary) {
      p.local = READ;
      arbitrate(page);
    } else {
      p.waiting = true;
      queue(WANT_READ, page);
    }
    return true;
  }

  void resetWindow() {
    if (sequential >= 3) ++windowResets;
    window = 2;
    sequential = 0;
    nextPage = UINT64_MAX;
    windowStart = windowEnd = 0;
  }

  void observeWindow(uint32_t page) {
    if (page != nextPage) resetWindow();
    else if (sequential >= 3 && nextPage == windowEnd && nextPage - windowStart == window) {
      // A demand beyond the entire previous request window confirms continuation.
      window = std::min(windowLimit, window * 2);
    }
    sequential = std::min(3u, sequential + 1);
    windowStart = nextPage = uint64_t(page) + 1;
    windowEnd = nextPage;
    if (sequential == 3) {
      windowEnd = std::min<uint64_t>(pages.size(), nextPage + window);
      if (windowPeak.load(std::memory_order_relaxed) < window) windowPeak.store(window);
    }
  }

  void issueWindow() {
    if (nextPage >= windowEnd || !output.empty() || inFlight >= window ||
        finishRequested.load() || peerFinished) return;
    // Keep the next real fault behind at most one small group of unsent requests.
    // These remain ordinary individual read frames on the wire.
    constexpr unsigned burst = 4;
    Bytes batch;
    batch.reserve(burst * sizeof(Header));
    readBatch = &batch;
    for (unsigned i = 0; i < burst && nextPage < windowEnd && inFlight < window; ++i) {
      if (!prefetch(nextPage)) { windowEnd = nextPage; break; }
      ++nextPage;
      ++windowIssued;
    }
    readBatch = nullptr;
    if (!batch.empty()) {
      output.push_back(std::move(batch));
      auto current = inFlight.load(std::memory_order_relaxed);
      if (windowInFlightPeak.load(std::memory_order_relaxed) < current) windowInFlightPeak.store(current);
    }
  }

  void predict(uint32_t page) {
    if (!ahead || finishRequested.load() || peerFinished) return;
    if (windowLimit > 2) { observeWindow(page); return; }
    sequential = page == nextPage ? std::min(3u, sequential + 1) : 1;
    nextPage = uint64_t(page) + 1;
    if (sequential < 3 || output.size() > 1) return;
    while (inFlight < 2 && nextPage < pages.size() && nextPage <= uint64_t(page) + 2) {
      if (!prefetch(nextPage)) break;
      ++nextPage;
    }
  }

  static uint64_t nanos() {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
  }

  void demand(uint32_t page, Access access, size_t offset) {
    if (profile.empty()) return;
    auto& sample = profile[page];
    auto& count = access == READ ? sample.reads : sample.writes;
    if (profileOffsets.load(std::memory_order_relaxed)) {
      std::lock_guard lock(offsetMutex);
      if (profileOffsets.load(std::memory_order_relaxed)) {
        const uint64_t bucket = offset / faultBucketBytes;
        offsets.record(bucket, access);
        if (!sample.started) {
          sample.firstFaultBucket = bucket;
          sample.faultEpoch = faultEpoch;
        }
      }
      count.fetch_add(1, std::memory_order_relaxed);
    } else count.fetch_add(1, std::memory_order_relaxed);
    sample.desired = std::max(sample.desired, access);
    if (!sample.started) {
      sample.started = nanos();
      sample.context = context(pages[page], sample.started);
      sample.upgrade = pages[page].owner == SHARED && access == WRITE;
      ++activeDemands;
    }
  }

  void receivedPage(uint32_t page) {
    ++received;
    if (!profileOffsets.load(std::memory_order_relaxed)) return;
    std::lock_guard lock(offsetMutex);
    if (!profileOffsets.load(std::memory_order_relaxed)) return;
    const auto& sample = profile[page];
    if (sample.started && sample.faultEpoch == faultEpoch) {
      const auto bucket = offsets.buckets.find(sample.firstFaultBucket);
      if (bucket != offsets.buckets.end()) { ++bucket->second.fetches; return; }
    }
    ++offsets.unattributedFetches;
  }

  void granted(uint32_t page) {
    if (pages[page].speculative) {
      pages[page].speculative = false;
      --inFlight;
    }
    if (profile.empty()) return;
    auto& sample = profile[page];
    bool writable = pages[page].owner == (primary ? PRIMARY : SECONDARY);
    if (sample.started && (writable || (pages[page].owner == SHARED && sample.desired == READ))) {
      const uint64_t elapsed = nanos() - sample.started;
      waitNs += elapsed;
      --activeDemands;
      if (ownershipModel) {
        const float micros = std::clamp(float(elapsed) / 1000, 1.0f, 1'000'000.0f);
        recentGrantUs += (micros - recentGrantUs) / 32;
        auto& observed = observations[page];
        if (observed.timingAuditUpgrade && writable) {
          // Price the upgrade in the context where we originally chose shared access.
          logistic.trainGrant(observed.context, true, micros);
          auditedUpgrades.fetch_add(1, std::memory_order_relaxed);
          auditedUpgradeNs.fetch_add(elapsed, std::memory_order_relaxed);
          observed.timingAuditUpgrade = false;
        } else {
          logistic.trainGrant(sample.context, sample.upgrade, micros);
        }
        ++grantSamples;
      }
      ++waited;
      sample.started = 0;
      sample.desired = NONE;
    }
  }

  void onFault() {
#ifdef __APPLE__
    size_t offset;
    bool writing;
    if (!darwin->next(offset, writing)) return;
    tookFault = true;
    Access access = writing ? WRITE : READ;
#else
    uffd_msg msg{};
    ssize_t n = read(uffd, &msg, sizeof(msg));
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
    check(n == sizeof(msg), "read userfaultfd");
    tookFault = true;
    require(msg.event == UFFD_EVENT_PAGEFAULT, "unexpected userfaultfd event");
    auto offset = msg.arg.pagefault.address - reinterpret_cast<uintptr_t>(base);
    require(offset < length, "fault outside Wasm memory");
    Access access = msg.arg.pagefault.flags & (UFFD_PAGEFAULT_FLAG_WRITE | UFFD_PAGEFAULT_FLAG_WP) ? WRITE : READ;
#endif
    uint32_t page = offset / pageSize;
    auto& p = pages[page];
    bool missing = primary ? p.owner == SECONDARY : p.owner == PRIMARY;
    bool needsPeer = missing || (p.owner == SHARED && access == WRITE);
    bool newRead = missing && access == READ && !p.waiting && p.recall == HELLO;
    Access request = access;
    if (ownershipModel && newRead && !p.speculative) {
      auto& sample = observations[page];
      sample.score = p.upgradeScore;
      sample.context = context(p, nanos());
      sample.probability = logistic.predict(page, sample.score, sample.context);
      bool eligible = sample.probability >= .80f;
      if (eligible && speculate && useLatency && sample.probability < logistic.writeThreshold(sample.context)) {
        eligible = false;
        ++costChangedDecisions;
      }
      ++ownershipMlObserved;
      p.auditUpgrade = eligible && (!speculate || selectAudit());
      if (p.auditUpgrade) ownershipAuditsSelected.fetch_add(1, std::memory_order_relaxed);
      p.observingUpgrade = !eligible || p.auditUpgrade;
      if (!p.observingUpgrade) {
        // Normal exclusive acquisition on an actual read fault. The owner must
        // still revoke its copy before this host can access the page.
        request = WRITE;
        sample.earlyExclusive = true;
        ++ownershipPredictions;
      }
    } else if (ownershipModel && p.owner == SHARED && access == WRITE) {
      if (p.auditUpgrade && !profile[page].started) observations[page].timingAuditUpgrade = true;
      observeUpgrade(page, true);
    }
    if (windowLimit > 2 && (access == WRITE || p.writeCooldown)) {
      resetWindow();
      newRead = false;
    }
    if (needsPeer) demand(page, access, offset);
    if (ahead && access == WRITE) p.writeCooldown = 8;
    else if (p.writeCooldown) --p.writeCooldown;
    if (primary) {
      p.local = std::max(p.local, request);
      arbitrate(page);
    } else if (p.owner == SECONDARY || (p.owner == SHARED && access == READ)) {
      wake(page);
    } else if (!p.waiting) {
      queue(request == WRITE ? WANT_WRITE : WANT_READ, page);
      p.waiting = true;
    }
    if (newRead) predict(page);
  }

  void onFrame(Op op, uint32_t page, const uint8_t* data) {
    if (op == HELLO || op == HELLO_LZ4) {
      uint64_t h[3];
      memcpy(h, data, sizeof(h));
      require(!helloDone && page == 0 && be64toh(h[0]) == pageSize &&
                  be64toh(h[1]) == length && be64toh(h[2]) == !primary,
              "incompatible peer layout or role");
      compressionNegotiated.store(codec && op == HELLO_LZ4, std::memory_order_relaxed);
      helloDone = true;
      return;
    }
    require(helloDone && page < pages.size(), "bad peer page request");
    if (op == QUIESCED) {
      require(!peerFinished && !page, "invalid shutdown handshake");
      peerFinished = true;
      return;
    }
    auto& p = pages[page];
    if (primary) {
      if (op == WANT_READ || op == WANT_WRITE) {
        require(p.remote == NONE, "duplicate secondary request");
        if (ahead && op == WANT_WRITE) p.writeCooldown = 8;
        if (windowLimit > 2 && op == WANT_WRITE) resetWindow();
        p.remote = op == WANT_WRITE ? WRITE : READ;
      } else {
        require((op == RETURN_WRITE && p.recall == RECALL_WRITE) ||
                (op == RETURN_READ && p.recall == RECALL_READ) ||
                (op == INVALIDATED && p.recall == INVALIDATE), "unexpected recall response");
        if (op == INVALIDATED) protect(page, false);
        else { install(page, data, op == RETURN_READ); receivedPage(page); }
        p.owner.store(op == RETURN_READ ? SHARED : PRIMARY, std::memory_order_relaxed);
        if (p.owner == PRIMARY) won(p); else p.acquired = 0;
        if (p.owner == PRIMARY || p.local == READ) p.local = NONE;
        p.recall = HELLO;
        granted(page);
      }
      arbitrate(page);
    } else if (op == RECALL_READ || op == RECALL_WRITE || op == INVALIDATE) {
      if (ahead && op != RECALL_READ) p.writeCooldown = 8;
      if (windowLimit > 2 && op != RECALL_READ) resetWindow();
      if (op == INVALIDATE) {
        require(p.owner == SHARED, "invalidated page without a shared copy");
        discard(page);
        queue(INVALIDATED, page);
      } else {
        require(p.owner == SECONDARY, "recalled page without exclusive ownership");
        if (holding(p, op, page)) return;
        p.surrendered = nanos();
        give(page, op == RECALL_WRITE ? RETURN_WRITE : RETURN_READ, op == RECALL_READ);
      }
      p.owner.store(op == RECALL_READ ? SHARED : PRIMARY, std::memory_order_relaxed);
    } else {
      require(p.waiting, "unsolicited page grant");
      p.waiting = false;
      if (op == GRANT_READ || op == GRANT_WRITE) {
        require(p.owner == PRIMARY, "page grant would overwrite resident memory");
        install(page, data, op == GRANT_READ);
        p.owner.store(op == GRANT_READ ? SHARED : SECONDARY, std::memory_order_relaxed);
        if (op == GRANT_WRITE) won(p); else p.acquired = 0;
        receivedPage(page);
      } else if (op == UPGRADE) {
        require(p.owner == SHARED, "upgrading a missing page");
        protect(page, false);
        p.owner.store(SECONDARY, std::memory_order_relaxed);
        won(p);
      } else {
        require(op == SATISFIED && p.owner != PRIMARY, "unexpected page grant");
        wake(page);
      }
      granted(page);
    }
  }

  // True when bytes arrived.
  bool receive() {
    if (!wire->receive(input)) return false;
    size_t pos = 0;
    while (input.size() - pos >= sizeof(Header)) {
      Header h;
      memcpy(&h, input.data() + pos, sizeof(h));
      uint32_t flags = ntohl(h.op);
      auto op = static_cast<Op>(flags & ~COMPRESSED);
      bool encoded = flags & COMPRESSED;
      bool hello = op == HELLO || op == HELLO_LZ4;
      bool pageData = carriesPage(op);
      require(hello || (op >= WANT_READ && op <= QUIESCED), "unknown page frame");
      require(!encoded || (pageData && compressionNegotiated.load(std::memory_order_relaxed)),
              "compressed frame without negotiated LZ4 page transfer");
      require(!pageData || (helloDone && ntohl(h.page) < pages.size()), "bad page payload header");
      size_t available = input.size() - pos - sizeof(h);
      size_t payloadSize = hello ? 3 * sizeof(uint64_t) : pageData ? pageSize : 0;
      const uint8_t* payload = input.data() + pos + sizeof(h);
      if (encoded) {
        uint32_t wireSize;
        if (available < sizeof(wireSize)) break;
        memcpy(&wireSize, payload, sizeof(wireSize));
        size_t blockSize = ntohl(wireSize);
        require(blockSize > 0 && blockSize < pageSize - sizeof(wireSize), "invalid compressed page length");
        payloadSize = sizeof(wireSize) + blockSize;
        if (available < payloadSize) break;
        int size = codec->decompress(reinterpret_cast<const char*>(payload + sizeof(wireSize)),
            reinterpret_cast<char*>(decoded.data()), static_cast<int>(blockSize), static_cast<int>(pageSize));
        require(size == static_cast<int>(pageSize), "LZ4 block does not decode to one page");
        payload = decoded.data();
      } else if (available < payloadSize) break;
      onFrame(op, ntohl(h.page), payload);
      if (pageData) incoming.complete(encoded, payloadSize);
      pos += sizeof(h) + payloadSize;
    }
    input.erase(input.begin(), input.begin() + pos);
    return true;
  }

  // True when the transport accepted bytes.
  bool sendSome() {
    iovec vectors[16];
    size_t count = std::min(output.size(), std::size(vectors));
    for (size_t i = 0; i < count; ++i) {
      auto offset = i == 0 ? outOffset : 0;
      vectors[i] = {output[i].data() + offset, output[i].size() - offset};
    }
    size_t n = wire->send(vectors, count);
    if (!n) return false;
    while (n > 0) {
      auto& packet = output.front();
      size_t sent = std::min(n, packet.size() - outOffset);
      n -= sent;
      outOffset += sent;
      if (outOffset < packet.size()) break;
      Header h;
      memcpy(&h, packet.data(), sizeof(h));
      auto flags = ntohl(h.op);
      if (carriesPage(static_cast<Op>(flags & ~COMPRESSED)))
        outgoing.complete(flags & COMPRESSED, packet.size() - sizeof(h));
      output.pop_front();
      outOffset = 0;
    }
    return true;
  }

  // Drain the transport, the fault queue and the output without sleeping.
  // Returns whether anything moved.
  bool work() {
    // Export sees complete learner updates. V8 allocation stays outside the lock.
    std::unique_lock guard(modelMutex, std::defer_lock);
    if (ownershipModel) guard.lock();
    bool moved = false, faulted = false;
    wire->pump();
    while (receive()) moved = true;
    if (!held.empty() && releaseHeld()) moved = true;
    for (;;) {
      tookFault = false;
      onFault();
      if (!tookFault) break;
      moved = faulted = true;
    }
    if (moved && !faulted && windowLimit > 2) issueWindow();
    while (!output.empty() && sendSome()) moved = true;
    return moved;
  }

  void run() {
    uint64_t lastWork = nanos();
    while (!stopping.load()) {
      if (finishRequested.load() && !localFinished && !inFlight) {
        queue(QUIESCED, 0);
        localFinished = true;
      }
      if (localFinished && peerFinished && output.empty()) return;
      if (work()) { lastWork = nanos(); continue; }
      // A reply usually follows a request within microseconds. Waiting for it
      // here avoids a sleep and a wake-up on every page.
      // A held page is due within microseconds: keep polling until it is served.
      if (!held.empty() || (pollNs && nanos() - lastWork < pollNs)) {
#if defined(__aarch64__)
        __asm__ __volatile__("isb");
#elif defined(__x86_64__)
        __builtin_ia32_pause();
#endif
        continue;
      }
      if (!wire->arm()) continue;
#ifdef __APPLE__
      int faults = darwin->descriptor();
#else
      int faults = uffd;
#endif
      pollfd p[] = {{wire->fd(), short(POLLIN | (wire->pollsOutput() && !output.empty() ? POLLOUT : 0)), 0},
                    {faults, POLLIN, 0}, {control, POLLIN, 0}};
      int woken = poll(p, 3, wire->idleProbeMs());
      if (woken < 0) { if (errno == EINTR) continue; check(false, "poll"); }
      if (stopping.load()) return;
      if (!woken) { wire->probe(); continue; }
      require(!(p[0].revents & (POLLERR | POLLNVAL)) &&
              !(p[1].revents & (POLLERR | POLLHUP | POLLNVAL)), "pager descriptor error");
      if (p[0].revents & POLLIN) wire->woke();
      if (p[2].revents & POLLIN) { uint64_t tick; check(read(control, &tick, sizeof(tick)) == sizeof(tick), "eventfd"); }
      lastWork = nanos();
    }
  }
};

// A direct RDMA wire is opened before attach() so both hosts can exchange
// queue coordinates and check the route. attach() takes it in place of a socket.
struct WireHolder {
  std::shared_ptr<Wire> wire;
  Global<External> callbackData;
  uint64_t sent = 0, received = 0;  // kept after close(), for receipts
  void snapshot() { if (wire) { sent = wire->txBytes.load(); received = wire->rxBytes.load(); } }
  static void cleanup(void* data) { delete static_cast<WireHolder*>(data); }
};

WireHolder* holderOf(Isolate* isolate, Local<Context> ctx, Local<Value> value) {
  if (!value->IsObject()) return nullptr;
  Local<Value> handle;
  if (!value.As<Object>()->Get(ctx, String::NewFromUtf8Literal(isolate, "handle")).ToLocal(&handle) ||
      !handle->IsExternal()) return nullptr;
  return static_cast<WireHolder*>(handle.As<External>()->Value());
}

#ifdef UNKERNEL_VERBS
WireHolder* heldBy(const FunctionCallbackInfo<Value>& a) {
  return static_cast<WireHolder*>(a.Data().As<External>()->Value());
}
VerbsWire* verbsOf(const FunctionCallbackInfo<Value>& a) {
  auto* held = heldBy(a);
  require(held->wire != nullptr, "RDMA wire is closed");
  return static_cast<VerbsWire*>(held->wire.get());
}
template <class Body>
void guarded(const FunctionCallbackInfo<Value>& a, Body body) {
  try { body(); }
  catch (const std::exception& e) {
    a.GetIsolate()->ThrowException(Exception::Error(String::NewFromUtf8(a.GetIsolate(), e.what()).ToLocalChecked()));
  }
}

void openWire(const FunctionCallbackInfo<Value>& args) {
  auto isolate = args.GetIsolate();
  auto ctx = isolate->GetCurrentContext();
  guarded(args, [&] {
    require(args.Length() == 3 && args[0]->IsString() && args[1]->IsUint32() && args[2]->IsUint32(),
            "openWire requires (device, port, gidIndex)");
    String::Utf8Value device(isolate, args[0]);
    auto verbs = std::make_shared<VerbsWire>(*device, args[1].As<Uint32>()->Value(), args[2].As<Uint32>()->Value());
    auto held = std::make_unique<WireHolder>();
    held->wire = verbs;
    auto data = External::New(isolate, held.get());
    held->callbackData.Reset(isolate, data);
    auto object = Object::New(isolate);
    auto method = [&](const char* name, FunctionCallback callback) {
      object->Set(ctx, String::NewFromUtf8(isolate, name).ToLocalChecked(),
                  Function::New(ctx, callback, data).ToLocalChecked()).Check();
    };
    object->Set(ctx, String::NewFromUtf8Literal(isolate, "handle"), data).Check();
    object->Set(ctx, String::NewFromUtf8Literal(isolate, "local"),
                String::NewFromUtf8(isolate, verbs->local().c_str()).ToLocalChecked()).Check();
    method("connect", [](const FunctionCallbackInfo<Value>& a) {
      guarded(a, [&] {
        require(a.Length() == 1 && a[0]->IsString(), "connect requires the peer's coordinates");
        String::Utf8Value remote(a.GetIsolate(), a[0]);
        verbsOf(a)->connect(*remote);
      });
    });
    method("handshake", [](const FunctionCallbackInfo<Value>& a) {
      guarded(a, [&] {
        require(a.Length() == 1 && a[0]->IsUint32(), "handshake requires a timeout in milliseconds");
        a.GetReturnValue().Set(verbsOf(a)->handshake(a[0].As<Uint32>()->Value()));
      });
    });
    method("stats", [](const FunctionCallbackInfo<Value>& a) {
      auto i = a.GetIsolate();
      auto c = i->GetCurrentContext();
      auto* held = heldBy(a);
      held->snapshot();
      auto result = Object::New(i);
      result->Set(c, String::NewFromUtf8Literal(i, "sent"), Number::New(i, held->sent)).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "received"), Number::New(i, held->received)).Check();
      a.GetReturnValue().Set(result);
    });
    // Drops this handle. An attached pager keeps the wire until it stops.
    method("close", [](const FunctionCallbackInfo<Value>& a) {
      auto* held = heldBy(a);
      held->snapshot();
      held->wire.reset();
    });
    node::AddEnvironmentCleanupHook(isolate, WireHolder::cleanup, held.get());
    held->callbackData.SetWeak(held.get(), [](const WeakCallbackInfo<WireHolder>& info) {
      info.GetParameter()->callbackData.Reset();
      info.SetSecondPassCallback([](const WeakCallbackInfo<WireHolder>& info) {
        auto* held = info.GetParameter();
        node::RemoveEnvironmentCleanupHook(info.GetIsolate(), WireHolder::cleanup, held);
        delete held;
      });
    }, WeakCallbackType::kParameter);
    held.release();
    args.GetReturnValue().Set(object);
  });
}
#endif

void attach(const FunctionCallbackInfo<Value>& args) {
  auto isolate = args.GetIsolate();
  auto ctx = isolate->GetCurrentContext();
  try {
    auto* held = args.Length() >= 2 ? holderOf(isolate, ctx, args[1]) : nullptr;
    require(args.Length() >= 3 && args.Length() <= 16 &&
            (args.Length() < 4 || args[3]->IsBoolean()) && (args.Length() < 5 || args[4]->IsBoolean()) &&
            (args.Length() < 6 || args[5]->IsBoolean()) && (args.Length() < 7 || args[6]->IsBoolean()) &&
            (args.Length() < 8 || (args[7]->IsUint32() && args[7].As<Uint32>()->Value() >= 2 &&
                                    args[7].As<Uint32>()->Value() <= 32)) &&
            (args.Length() < 9 || args[8]->IsBoolean()) && (args.Length() < 10 || args[9]->IsBoolean()) &&
            (args.Length() < 11 || args[10]->IsNull() ||
             (args[10]->IsUint8Array() && node::Buffer::HasInstance(args[10]))) &&
            (args.Length() < 12 || args[11]->IsString()) &&
            args[0]->IsWasmMemoryObject() &&
            (args.Length() < 13 || args[12]->IsNull() || (args[12]->IsUint32() && args[12].As<Uint32>()->Value() <= 5000)) &&
            (args.Length() < 14 || (args[13]->IsUint32() && args[13].As<Uint32>()->Value() <= 5000)) &&
            (args.Length() < 15 || args[14]->IsBoolean()) &&
            (args.Length() < 16 || args[15]->IsBoolean()) &&
            (args[1]->IsInt32() || held) && args[2]->IsBoolean(),
            "attach requires (WebAssembly.Memory, connectedFd | wire, primary[, readAhead, profile, compression, false, maxReadAhead (2..32), false, predictOwnership, modelSeed, ownershipPolicy, pollMicroseconds (0..5000) | null, holdMicroseconds (0..5000), adaptiveHold, latencyAware])");
    require(args.Length() < 16 || !args[15]->IsTrue() || args[9]->IsTrue(),
            "Latency-aware ownership requires online learning");
    require(!held || held->wire != nullptr, "RDMA wire is closed");
    int pollUs = args.Length() >= 13 && args[12]->IsUint32() ? int(args[12].As<Uint32>()->Value()) : -1;
    unsigned holdUs = args.Length() >= 14 ? args[13].As<Uint32>()->Value() : 0;
    bool adaptive = args.Length() >= 15 && args[14]->IsTrue();
    std::shared_ptr<Wire> wire = held ? held->wire : std::make_shared<SocketWire>(args[1].As<Int32>()->Value());
    require(!(args.Length() >= 7 && args[6]->IsTrue()) && !(args.Length() >= 9 && args[8]->IsTrue()),
            "Learned page successors were removed; use deterministic read-ahead or logistic ownership");
    bool ownership = args.Length() >= 10 && args[9]->IsTrue();
    OwnershipMode mode = ownership ? OwnershipMode::Predict : OwnershipMode::Off;
    if (args.Length() >= 12) {
      bool observe = args[11]->StrictEquals(String::NewFromUtf8Literal(isolate, "observe"));
      bool logistic = args[11]->StrictEquals(String::NewFromUtf8Literal(isolate, "logistic"));
      bool off = args[11]->StrictEquals(String::NewFromUtf8Literal(isolate, "off"));
      // Older policy wrappers sent "heuristic" even when ownership was disabled.
      bool legacyOff = args[11]->StrictEquals(String::NewFromUtf8Literal(isolate, "heuristic"));
      require(ownership ? (logistic || observe) : off || legacyOff,
              "ownershipPolicy must match predictOwnership: logistic or observe when enabled, off when disabled");
      if (observe) mode = OwnershipMode::Observe;
    }
    auto buf = args[0].As<WasmMemoryObject>()->Buffer();
    require(buf->IsSharedArrayBuffer(), "expected shared WebAssembly.Memory");
    auto bytes = buf.As<SharedArrayBuffer>()->GetBackingStore();
    std::optional<std::span<const uint8_t>> seed;
    if (args.Length() >= 11 && !args[10]->IsNull()) {
      require(!args[10].As<Uint8Array>()->Buffer()->GetBackingStore()->IsShared(),
              "model seed requires an unshared Buffer");
      seed.emplace(reinterpret_cast<const uint8_t*>(node::Buffer::Data(args[10])), node::Buffer::Length(args[10]));
    }
    auto pager = std::make_unique<Pager>(bytes, std::move(wire),
                                         args[2].As<Boolean>()->Value(),
                                         args.Length() >= 4 && args[3]->IsTrue(),
                                         args.Length() >= 5 && args[4]->IsTrue(),
                                         args.Length() >= 6 && args[5]->IsTrue(),
                                         args.Length() >= 8 ? args[7].As<Uint32>()->Value() : 2,
                                         mode, seed, pollUs, holdUs, adaptive, args.Length() >= 16 && args[15]->IsTrue());
    auto data = External::New(isolate, pager.get());
    pager->callbackData.Reset(isolate, data);
    auto stats = Function::New(ctx, [](const FunctionCallbackInfo<Value>& a) {
      auto i = a.GetIsolate();
      auto c = i->GetCurrentContext();
      auto* p = static_cast<Pager*>(a.Data().As<External>()->Value());
      auto result = Object::New(i);
      result->Set(c, String::NewFromUtf8Literal(i, "sent"), Number::New(i, p->sent.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "received"), Number::New(i, p->received.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "invalidations"), Number::New(i, p->invalidations.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "compressionNegotiated"),
                  Boolean::New(i, p->compressionNegotiated.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "rawSent"), Number::New(i, p->outgoing.raw.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "rawReceived"), Number::New(i, p->incoming.raw.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "compressedSent"), Number::New(i, p->outgoing.compressed.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "compressedReceived"), Number::New(i, p->incoming.compressed.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "wireBytesSent"), Number::New(i, p->outgoing.wireBytes.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "wireBytesReceived"), Number::New(i, p->incoming.wireBytes.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "prefetched"), Number::New(i, p->prefetched.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "prefetchInFlight"), Number::New(i, p->inFlight.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "grantLatencySamples"), Number::New(i, p->grantSamples.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "latencyChangedDecisions"), Number::New(i, p->costChangedDecisions.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipPredictions"), Number::New(i, p->ownershipPredictions.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "modelRestored"), Number::New(i, p->modelRestored)).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipAuditsSelected"), Number::New(i, p->ownershipAuditsSelected.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipAudited"), Number::New(i, p->ownershipAudited.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipCorrect"), Number::New(i, p->ownershipCorrect.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipAuditedUpgrades"), Number::New(i, p->auditedUpgrades.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipAuditedUpgradeNs"), Number::New(i, p->auditedUpgradeNs.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipEarlyReadRecalls"), Number::New(i, p->earlyReadRecalls.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipEarlyWriteRecalls"), Number::New(i, p->earlyWriteRecalls.load())).Check();
      auto evaluated = p->ownershipMlEvaluated.load();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipMlObserved"), Number::New(i, p->ownershipMlObserved.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipMlEvaluated"), Number::New(i, evaluated)).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipMlBrierSum"), Number::New(i, p->ownershipMlBrierSum.load())).Check();
      auto count = p->initialTrainingCount + std::min(UINT64_MAX - p->initialTrainingCount, evaluated);
      result->Set(c, String::NewFromUtf8Literal(i, "ownershipMlTrainingCount"), Number::New(i, count)).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "windowPeak"), Number::New(i, p->windowPeak.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "windowInFlightPeak"), Number::New(i, p->windowInFlightPeak.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "windowIssued"), Number::New(i, p->windowIssued.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "windowResets"), Number::New(i, p->windowResets.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "waitNs"), Number::New(i, p->waitNs.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "transport"), String::NewFromUtf8(i, p->transport.c_str()).ToLocalChecked()).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "holds"), Number::New(i, p->holds.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "pollUs"), Number::New(i, p->pollMicroseconds())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "waited"), Number::New(i, p->waited.load())).Check();
      if (a.Length() && a[0]->IsTrue()) {
        struct Fault {
          uint32_t page, reads, writes;
          uint64_t total() const { return uint64_t(reads) + writes; }
        };
        auto hotter = [](const Fault& a, const Fault& b) {
          return a.total() != b.total() ? a.total() > b.total() : a.page < b.page;
        };
        const bool compact = a.Length() > 1;
        if (compact && (!a[1]->IsUint32() || a[1].As<Uint32>()->Value() > 100)) {
          i->ThrowException(Exception::RangeError(String::NewFromUtf8Literal(i, "Expected 0..100 hot pages")));
          return;
        }
        const unsigned limit = compact ? a[1].As<Uint32>()->Value() : 0;
        const bool includeOffsets = a.Length() > 2 && a[2]->IsTrue();
        std::array<Fault, 100> top;
        unsigned kept = 0;
        auto faults = Array::New(i);
        auto append = [&](const Fault& f) {
          Local<Value> fields[] = {Number::New(i, f.page), Number::New(i, f.reads), Number::New(i, f.writes)};
          faults->Set(c, faults->Length(), Array::New(i, fields, 3)).Check();
        };
        uint64_t reads = 0, writes = 0;
        size_t active = 0;
        FaultOffsets offsets;
        // A reset cuts the page counts and the optional offset histogram at
        // the same boundary while offset profiling is active.
        std::unique_lock lock(p->offsetMutex);
        if (p->profileOffsets.load(std::memory_order_relaxed)) {
          offsets = std::move(p->offsets);
          p->offsets = {};
        }
        for (size_t page = 0; page < p->profile.size(); ++page) {
          auto& sample = p->profile[page];
          if (!sample.reads.load(std::memory_order_relaxed) && !sample.writes.load(std::memory_order_relaxed)) continue;
          Fault f{static_cast<uint32_t>(page), sample.reads.exchange(0, std::memory_order_relaxed),
                  sample.writes.exchange(0, std::memory_order_relaxed)};
          if (!compact) { append(f); continue; }
          reads += f.reads;
          writes += f.writes;
          ++active;
          if (kept < limit) {
            top[kept++] = f;
            std::push_heap(top.begin(), top.begin() + kept, hotter);
          } else if (kept && hotter(f, top[0])) {
            std::pop_heap(top.begin(), top.begin() + kept, hotter);
            top[kept - 1] = f;
            std::push_heap(top.begin(), top.begin() + kept, hotter);
          }
        }
        ++p->faultEpoch;
        p->profileOffsets.store(includeOffsets && p->exactFaultAddress && !p->profile.empty(),
                                std::memory_order_relaxed);
        lock.unlock();
        if (compact) {
          std::sort_heap(top.begin(), top.begin() + kept, hotter);
          for (unsigned n = 0; n < kept; ++n) append(top[n]);
          result->Set(c, String::NewFromUtf8Literal(i, "hottest"), faults).Check();
          result->Set(c, String::NewFromUtf8Literal(i, "readFaults"), Number::New(i, reads)).Check();
          result->Set(c, String::NewFromUtf8Literal(i, "writeFaults"), Number::New(i, writes)).Check();
          result->Set(c, String::NewFromUtf8Literal(i, "faultedPages"), Number::New(i, active)).Check();
        } else result->Set(c, String::NewFromUtf8Literal(i, "faults"), faults).Check();
        if (includeOffsets) {
          Local<Value> histogram = Null(i);
          if (p->exactFaultAddress && !p->profile.empty()) {
            auto summary = Object::New(i);
            auto rows = Array::New(i);
            const size_t bucketsPerPage = p->pageSize / faultBucketBytes;
            uint64_t fetches = offsets.unattributedFetches;
            std::array<uint32_t, 100> selected;
            for (unsigned n = 0; n < kept; ++n) selected[n] = top[n].page;
            const auto end = selected.begin() + kept;
            std::sort(selected.begin(), end);
            for (const auto& [id, bucket] : offsets.buckets) {
              fetches += bucket.fetches;
              const uint32_t page = id / bucketsPerPage;
              if (!std::binary_search(selected.begin(), end, page)) continue;
              const size_t offset = id % bucketsPerPage * faultBucketBytes;
              Local<Value> fields[] = {Number::New(i, page), Number::New(i, offset),
                Number::New(i, bucket.reads), Number::New(i, bucket.writes), Number::New(i, bucket.fetches)};
              rows->Set(c, rows->Length(), Array::New(i, fields, 5)).Check();
            }
            summary->Set(c, String::NewFromUtf8Literal(i, "pageBytes"), Number::New(i, p->pageSize)).Check();
            summary->Set(c, String::NewFromUtf8Literal(i, "bucketBytes"), Number::New(i, faultBucketBytes)).Check();
            summary->Set(c, String::NewFromUtf8Literal(i, "dropped"), Number::New(i, offsets.dropped)).Check();
            summary->Set(c, String::NewFromUtf8Literal(i, "unattributedFetches"), Number::New(i, offsets.unattributedFetches)).Check();
            summary->Set(c, String::NewFromUtf8Literal(i, "fetches"), Number::New(i, fetches)).Check();
            summary->Set(c, String::NewFromUtf8Literal(i, "rows"), rows).Check();
            histogram = summary;
          }
          result->Set(c, String::NewFromUtf8Literal(i, "faultOffsets"), histogram).Check();
        }
      }
      a.GetReturnValue().Set(result);
    }, data).ToLocalChecked();
    auto handle = Object::New(isolate);
    handle->Set(ctx, String::NewFromUtf8Literal(isolate, "stats"), stats).Check();
    auto exportModel = Function::New(ctx, [](const FunctionCallbackInfo<Value>& a) {
      auto* p = static_cast<Pager*>(a.Data().As<External>()->Value());
      auto i = a.GetIsolate();
      try {
        auto model = p->exportModel();
        Local<Object> buffer;
        if (node::Buffer::Copy(i, reinterpret_cast<const char*>(model.data()), model.size()).ToLocal(&buffer))
          a.GetReturnValue().Set(buffer);
      } catch (const std::exception& e) {
        i->ThrowException(Exception::Error(String::NewFromUtf8(i, e.what()).ToLocalChecked()));
      }
    }, data).ToLocalChecked();
    handle->Set(ctx, String::NewFromUtf8Literal(isolate, "exportModel"), exportModel).Check();
    auto residency = Function::New(ctx, [](const FunctionCallbackInfo<Value>& a) {
      auto i = a.GetIsolate();
      auto* p = static_cast<Pager*>(a.Data().As<External>()->Value());
      try {
        auto votes = p->residency();
        Local<Object> buffer;
        if (node::Buffer::Copy(i, reinterpret_cast<const char*>(votes.data()), votes.size()).ToLocal(&buffer))
          a.GetReturnValue().Set(buffer);
      } catch (const std::exception& e) {
        i->ThrowException(Exception::Error(String::NewFromUtf8(i, e.what()).ToLocalChecked()));
      }
    }, data).ToLocalChecked();
    handle->Set(ctx, String::NewFromUtf8Literal(isolate, "residency"), residency).Check();
    auto weights = Function::New(ctx, [](const FunctionCallbackInfo<Value>& a) {
      auto* p = static_cast<Pager*>(a.Data().As<External>()->Value());
      auto snapshot = p->ownershipWeights(a.Length() && a[0]->IsTrue());
      auto buffer = ArrayBuffer::New(a.GetIsolate(), snapshot.size() * sizeof(float));
      memcpy(buffer->Data(), snapshot.data(), buffer->ByteLength());
      a.GetReturnValue().Set(Float32Array::New(buffer, 0, snapshot.size()));
    }, data).ToLocalChecked();
    handle->Set(ctx, String::NewFromUtf8Literal(isolate, "ownershipWeights"), weights).Check();
    auto close = Function::New(ctx, [](const FunctionCallbackInfo<Value>& a) {
      auto* p = static_cast<Pager*>(a.Data().As<External>()->Value());
      try { a.GetReturnValue().Set(p->finish(a.GetIsolate(), a.GetIsolate()->GetCurrentContext())); }
      catch (const std::exception& e) {
        auto i = a.GetIsolate();
        i->ThrowException(Exception::Error(String::NewFromUtf8(i, e.what()).ToLocalChecked()));
      }
    }, data).ToLocalChecked();
    handle->Set(ctx, String::NewFromUtf8Literal(isolate, "close"), close).Check();
    pager->start();
    node::AddEnvironmentCleanupHook(isolate, Pager::cleanup, pager.release());
    args.GetReturnValue().Set(handle);
  } catch (const std::exception& e) {
    isolate->ThrowException(Exception::Error(String::NewFromUtf8(isolate, e.what()).ToLocalChecked()));
  }
}

// Report what this host can support before a guest commits to a fabric shape.
void probe(const FunctionCallbackInfo<Value>& args) {
  auto i = args.GetIsolate();
  auto c = i->GetCurrentContext();
  auto result = Object::New(i);
  auto set = [&](const char* key, Local<Value> value) {
    result->Set(c, String::NewFromUtf8(i, key).ToLocalChecked(), value).Check();
  };
  auto text = [&](const char* value) { return String::NewFromUtf8(i, value).ToLocalChecked(); };
  set("pageSize", Number::New(i, fabricPageSize));
#ifdef __APPLE__
  set("darwinFaults", Boolean::New(i, DarwinFaults::supported()));
  set("userfaultfd", Boolean::New(i, false));
  set("userfaultfdReason", text("macOS uses VM protection faults"));
  set("threadIds", Boolean::New(i, false));
  set("lz4", Boolean::New(i, true));
#else
  int fd = syscall(SYS_userfaultfd, UFFD_USER_MODE_ONLY | O_NONBLOCK | O_CLOEXEC);
  int error = fd < 0 ? errno : 0;
  bool writeProtect = false, threadIds = false;
  if (fd >= 0) {
    uffdio_api api{};
    api.api = UFFD_API;
    if (ioctl(fd, UFFDIO_API, &api) == 0) {
      writeProtect = api.features & UFFD_FEATURE_PAGEFAULT_FLAG_WP;
      threadIds = api.features & UFFD_FEATURE_THREAD_ID;
    } else error = errno;
    close(fd);
  }
  set("userfaultfd", Boolean::New(i, fd >= 0 && writeProtect));
  if (fd < 0 || !writeProtect) set("userfaultfdReason", text(fd < 0 ? strerror(error) : "no write-protect faults"));
  set("threadIds", Boolean::New(i, threadIds));
  void* lz4 = dlopen("liblz4.so.1", RTLD_NOW | RTLD_LOCAL);
  bool block = lz4 && dlsym(lz4, "LZ4_compress_default") && dlsym(lz4, "LZ4_decompress_safe");
  set("lz4", Boolean::New(i, block));
  if (!block) set("lz4Reason", text(lz4 ? "liblz4.so.1 lacks the block API" : "liblz4.so.1 not found"));
  if (lz4) dlclose(lz4);
#endif
#ifdef UNKERNEL_VERBS
  set("rdmaDirect", Boolean::New(i, true));
#else
  set("rdmaDirect", Boolean::New(i, false));
#endif
  void* cuda = dlopen("libcuda.so.1", RTLD_NOW | RTLD_LOCAL);
  set("cudaDriver", Boolean::New(i, cuda != nullptr));
  if (cuda) dlclose(cuda);
  args.GetReturnValue().Set(result);
}

NODE_MODULE_INIT() {
  NODE_SET_METHOD(exports, "attach", attach);
  NODE_SET_METHOD(exports, "probe", probe);
#ifdef UNKERNEL_VERBS
  NODE_SET_METHOD(exports, "openWire", openWire);
#endif
}
}  // namespace
