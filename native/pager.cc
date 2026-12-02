#include <node.h>
#include <v8-wasm.h>

#include <arpa/inet.h>
#include <endian.h>
#include <fcntl.h>
#include <linux/userfaultfd.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <stdexcept>
#include <system_error>
#include <thread>
#include <vector>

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
  ~FD() { close(value); }
  FD(const FD&) = delete;
  operator int() const { return value; }
 private:
  int value;
};

enum Op : uint32_t { HELLO = 0x554b4601, REQUEST = 1, PAGE = 2 };
enum Ownership : unsigned char { ABSENT, REQUESTED, OWNED };
struct Header { uint32_t op, page; };

class Pager {
 public:
  std::shared_ptr<BackingStore> backing;
  FD stream, uffd;
  const size_t pageSize, length;
  uint8_t* const base;
  const bool primary;
  std::atomic<uint64_t> sent{0}, received{0};

  Pager(std::shared_ptr<BackingStore> memory, int peer, bool primary)
      : backing(std::move(memory)), stream(fcntl(peer, F_DUPFD_CLOEXEC, 3)),
        uffd(syscall(SYS_userfaultfd, UFFD_USER_MODE_ONLY | O_NONBLOCK | O_CLOEXEC)),
        pageSize(sysconf(_SC_PAGESIZE)), length(backing->ByteLength()),
        base(static_cast<uint8_t*>(backing->Data())), primary(primary),
        owners(length / pageSize, primary ? OWNED : ABSENT), zero(pageSize) {
    require(length && length % pageSize == 0 &&
                reinterpret_cast<uintptr_t>(base) % pageSize == 0 &&
                owners.size() <= UINT32_MAX, "unaligned or oversized Wasm memory");
    require(backing->IsShared() && backing->MaxByteLength() == length,
            "pager requires fixed-size shared Wasm memory");

    int type;
    socklen_t n = sizeof(type);
    check(getsockopt(stream, SOL_SOCKET, SO_TYPE, &type, &n) == 0, "SO_TYPE");
    require(type == SOCK_STREAM, "pager requires a dedicated connected stream socket");
    sockaddr_storage address{};
    n = sizeof(address);
    check(getpeername(stream, reinterpret_cast<sockaddr*>(&address), &n) == 0, "getpeername");

    std::unique_ptr<FILE, decltype(&fclose)> maps(fopen("/proc/self/maps", "r"), fclose);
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
    check(ioctl(uffd, UFFDIO_API, &api) == 0, "UFFDIO_API");
    uffdio_register reg{};
    reg.range = {addressInt, length};
    reg.mode = UFFDIO_REGISTER_MODE_MISSING | UFFDIO_REGISTER_MODE_WP;
    check(ioctl(uffd, UFFDIO_REGISTER, &reg) == 0, "UFFDIO_REGISTER");
    uint64_t needed = (1ull << _UFFDIO_COPY) | (1ull << _UFFDIO_WAKE) |
                      (1ull << _UFFDIO_WRITEPROTECT);
    require((reg.ioctls & needed) == needed, "missing userfaultfd operations");
    // A secondary may already have read the engine's demand-zero pages.
    if (!primary) check(madvise(base, length, MADV_DONTNEED) == 0, "discard fresh secondary");

    uint64_t hello[3] = {htobe64(pageSize), htobe64(length), htobe64(primary)};
    queue(HELLO, 0, hello, sizeof(hello));
  }

  void start() {
    thread = std::thread([this] {
      try { run(); }
      catch (const std::exception& e) {
        fprintf(stderr, "Unkernel fabric pager: %s\n", e.what());
        // Returning from a failed pager could unblock a guest into demand-zero memory.
        _exit(75);
      }
    });
  }

  void stop() {
    stopping.store(true);
    shutdown(stream, SHUT_RDWR);
    if (thread.joinable()) thread.join();
  }

 private:
  std::vector<Ownership> owners;
  Bytes zero, input;
  std::deque<Bytes> output;
  size_t outOffset = 0;
  bool helloDone = false;
  std::atomic<bool> stopping{false};
  std::thread thread;

  void queue(Op op, uint32_t page, const void* data = nullptr, size_t count = 0) {
    Header h{htonl(op), htonl(page)};
    Bytes frame(sizeof(h) + count);
    memcpy(frame.data(), &h, sizeof(h));
    if (count) memcpy(frame.data() + sizeof(h), data, count);
    output.push_back(std::move(frame));
  }

  uffdio_range range(uint32_t page) const {
    return {reinterpret_cast<uintptr_t>(base + size_t(page) * pageSize), pageSize};
  }

  void install(uint32_t page, const uint8_t* data, bool mayExist) {
    auto r = range(page);
    uffdio_copy copy{};
    copy.dst = r.start;
    copy.len = pageSize;
    copy.src = reinterpret_cast<uintptr_t>(data);
    if (ioctl(uffd, UFFDIO_COPY, &copy) == -1) {
      check(mayExist && errno == EEXIST, "UFFDIO_COPY");
      check(ioctl(uffd, UFFDIO_WAKE, &r) == 0, "UFFDIO_WAKE");
    }
  }

  void transfer(uint32_t page) {
    require(owners[page] == OWNED, "peer requested a page without ownership");
    auto r = range(page);
    // Populate any untouched demand-zero page before freezing its writers.
    install(page, zero.data(), true);
    uffdio_writeprotect protect{r, UFFDIO_WRITEPROTECT_MODE_WP};
    check(ioctl(uffd, UFFDIO_WRITEPROTECT, &protect) == 0, "freeze outgoing page");
    void* addr = reinterpret_cast<void*>(r.start);
    queue(PAGE, page, addr, pageSize);
    check(madvise(addr, pageSize, MADV_DONTNEED) == 0, "revoke outgoing page");
    owners[page] = ABSENT;
    // A writer sleeping on the old write-protected PTE must retry as a missing fault.
    check(ioctl(uffd, UFFDIO_WAKE, &r) == 0, "wake outgoing writers");
    ++sent;
  }

  void onFault() {
    uffd_msg msg{};
    ssize_t n = read(uffd, &msg, sizeof(msg));
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
    check(n == sizeof(msg), "read userfaultfd");
    require(msg.event == UFFD_EVENT_PAGEFAULT, "unexpected userfaultfd event");
    auto offset = msg.arg.pagefault.address - reinterpret_cast<uintptr_t>(base);
    require(offset < length, "fault outside Wasm memory");
    uint32_t page = offset / pageSize;
    if (owners[page] == OWNED) install(page, zero.data(), true);
    else if (owners[page] == ABSENT) {
      queue(REQUEST, page);
      owners[page] = REQUESTED;
    }
  }

  void onFrame(Op op, uint32_t page, const uint8_t* data) {
    if (op == HELLO) {
      uint64_t h[3];
      memcpy(h, data, sizeof(h));
      require(!helloDone && page == 0 && be64toh(h[0]) == pageSize &&
                  be64toh(h[1]) == length && be64toh(h[2]) == !primary,
              "incompatible peer layout or role");
      helloDone = true;
      return;
    }
    require(helloDone && page < owners.size(), "bad peer page request");
    if (op == REQUEST) transfer(page);
    else {
      require(owners[page] == REQUESTED, "unsolicited peer page");
      owners[page] = OWNED;
      install(page, data, false);
      ++received;
    }
  }

  void receive() {
    uint8_t chunk[64 * 1024];
    ssize_t n = recv(stream, chunk, sizeof(chunk), MSG_DONTWAIT);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
    check(n >= 0, "recv");
    require(n > 0, "page peer disconnected");
    input.insert(input.end(), chunk, chunk + n);
    size_t pos = 0;
    while (input.size() - pos >= sizeof(Header)) {
      Header h;
      memcpy(&h, input.data() + pos, sizeof(h));
      auto op = static_cast<Op>(ntohl(h.op));
      require(op == HELLO || op == REQUEST || op == PAGE, "unknown page frame");
      size_t len = sizeof(h) + (op == PAGE ? pageSize : op == HELLO ? 3 * sizeof(uint64_t) : 0);
      if (input.size() - pos < len) break;
      onFrame(op, ntohl(h.page), input.data() + pos + sizeof(h));
      pos += len;
    }
    input.erase(input.begin(), input.begin() + pos);
  }

  void sendSome() {
    auto& packet = output.front();
    ssize_t n = send(stream, packet.data() + outOffset, packet.size() - outOffset,
                     MSG_NOSIGNAL | MSG_DONTWAIT);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
    check(n > 0, "send");
    outOffset += n;
    if (outOffset == packet.size()) { output.pop_front(); outOffset = 0; }
  }

  void run() {
    while (!stopping.load()) {
      pollfd p[] = {{stream, short(POLLIN | (output.empty() ? 0 : POLLOUT)), 0},
                    {uffd, POLLIN, 0}};
      if (poll(p, 2, -1) < 0) { if (errno == EINTR) continue; check(false, "poll"); }
      if (stopping.load()) return;
      require(!(p[0].revents & (POLLERR | POLLNVAL)) &&
              !(p[1].revents & (POLLERR | POLLHUP | POLLNVAL)), "pager descriptor error");
      if (p[0].revents & (POLLIN | POLLHUP)) receive();
      if (p[0].revents & POLLOUT) sendSome();
      if (p[1].revents & POLLIN) onFault();
    }
  }
};

void attach(const FunctionCallbackInfo<Value>& args) {
  auto isolate = args.GetIsolate();
  auto ctx = isolate->GetCurrentContext();
  try {
    require(args.Length() == 3 && args[0]->IsWasmMemoryObject() &&
            args[1]->IsInt32() && args[2]->IsBoolean(),
            "attach requires (WebAssembly.Memory, connectedFd, primary)");
    auto buf = args[0].As<WasmMemoryObject>()->Buffer();
    require(buf->IsSharedArrayBuffer(), "expected shared WebAssembly.Memory");
    auto bytes = buf.As<SharedArrayBuffer>()->GetBackingStore();
    auto pager = std::make_unique<Pager>(bytes, args[1].As<Int32>()->Value(),
                                         args[2].As<Boolean>()->Value());
    auto stats = Function::New(ctx, [](const FunctionCallbackInfo<Value>& a) {
      auto i = a.GetIsolate();
      auto c = i->GetCurrentContext();
      auto* p = static_cast<Pager*>(a.Data().As<External>()->Value());
      auto result = Object::New(i);
      result->Set(c, String::NewFromUtf8Literal(i, "sent"), Number::New(i, p->sent.load())).Check();
      result->Set(c, String::NewFromUtf8Literal(i, "received"), Number::New(i, p->received.load())).Check();
      a.GetReturnValue().Set(result);
    }, External::New(isolate, pager.get())).ToLocalChecked();
    auto handle = Object::New(isolate);
    handle->Set(ctx, String::NewFromUtf8Literal(isolate, "stats"), stats).Check();
    pager->start();
    node::AddEnvironmentCleanupHook(isolate, [](void* data) {
      std::unique_ptr<Pager> p(static_cast<Pager*>(data));
      p->stop();
    }, pager.release());
    args.GetReturnValue().Set(handle);
  } catch (const std::exception& e) {
    isolate->ThrowException(Exception::Error(String::NewFromUtf8(isolate, e.what()).ToLocalChecked()));
  }
}

NODE_MODULE_INIT() {
  NODE_SET_METHOD(exports, "attach", attach);
}
}  // namespace
