#include <node.h>
#include <v8-wasm.h>

#include <arpa/inet.h>
#include <endian.h>
#include <fcntl.h>
#include <linux/userfaultfd.h>
#include <poll.h>
#include <sys/eventfd.h>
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
#include <uv.h>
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

enum Op : uint32_t {
  HELLO = 0x554b4602, WANT_READ = 1, WANT_WRITE, GRANT_READ, GRANT_WRITE,
  UPGRADE, SATISFIED, RECALL_READ, RECALL_WRITE, INVALIDATE, RETURN_READ,
  RETURN_WRITE, INVALIDATED, QUIESCED
};
enum Owner : uint8_t { PRIMARY, SECONDARY, SHARED };
enum Access : uint8_t { NONE, READ, WRITE };
struct State {
  Owner owner = PRIMARY;
  Access local = NONE, remote = NONE;
  Op recall = HELLO;
  bool waiting = false;
};
struct Header { uint32_t op, page; };

struct Closing {
  uv_async_t handle{};
  Isolate* isolate;
  Global<Context> context;
  Global<Promise::Resolver> resolver;
};

class Pager {
 public:
  std::shared_ptr<BackingStore> backing;
  FD stream, uffd, control;
  const size_t pageSize, length;
  uint8_t* const base;
  const bool primary;
  std::atomic<uint64_t> sent{0}, received{0}, invalidations{0};

  Pager(std::shared_ptr<BackingStore> memory, int peer, bool primary)
      : backing(std::move(memory)), stream(fcntl(peer, F_DUPFD_CLOEXEC, 3)),
        uffd(syscall(SYS_userfaultfd, UFFD_USER_MODE_ONLY | O_NONBLOCK | O_CLOEXEC)),
        control(eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC)),
        pageSize(sysconf(_SC_PAGESIZE)), length(backing->ByteLength()),
        base(static_cast<uint8_t*>(backing->Data())), primary(primary),
        pages(length / pageSize), zero(pageSize) {
    require(length && length % pageSize == 0 &&
                reinterpret_cast<uintptr_t>(base) % pageSize == 0 &&
                pages.size() <= UINT32_MAX, "unaligned or oversized Wasm memory");
    require(backing->IsShared() && backing->MaxByteLength() == length,
            "pager requires fixed-size shared Wasm memory");

    int type;
    socklen_t n = sizeof(type);
    check(getsockopt(stream, SOL_SOCKET, SO_TYPE, &type, &n) == 0, "SO_TYPE");
    require(type == SOCK_STREAM, "pager requires a dedicated connected stream socket");
    sockaddr_storage address{};
    n = sizeof(address);
    check(getpeername(stream, reinterpret_cast<sockaddr*>(&address), &n) == 0, "getpeername");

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
      try {
        run();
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
    work->isolate = i;
    work->context.Reset(i, ctx);
    work->resolver.Reset(i, resolver);
    int rc = uv_async_init(node::GetCurrentEventLoop(i), &work->handle, [](uv_async_t* h) {
      auto* w = static_cast<Closing*>(h->data);
      HandleScope scope(w->isolate);
      auto c = w->context.Get(w->isolate);
      Context::Scope entered(c);
      node::CallbackScope callback(w->isolate, w->resolver.Get(w->isolate), {0, 0});
      w->resolver.Get(w->isolate)->Resolve(c, Undefined(w->isolate)).Check();
      uv_close(reinterpret_cast<uv_handle_t*>(h), [](uv_handle_t* closed) {
        delete static_cast<Closing*>(closed->data);
      });
    });
    require(rc == 0, "failed to register close callback");
    work->handle.data = work.get();
    closing = work.release();
    closePromise.Reset(i, resolver->GetPromise());
    finishRequested.store(true);
    wakeControl();
    return resolver->GetPromise();
  }

  void stop() {
    stopping.store(true);
    wakeControl();
    if (thread.joinable()) thread.join();
  }

 private:
  Closing* closing = nullptr;
  Global<Promise> closePromise;
  std::vector<State> pages;
  std::atomic<bool> finishRequested{false};
  bool localFinished = false, peerFinished = false;
  void wakeControl() {
    uint64_t tick = 1;
    ssize_t ignored = write(control, &tick, sizeof(tick));
    (void)ignored;
  }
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

  void discard(uint32_t page) {
    auto r = range(page);
    check(madvise(reinterpret_cast<void*>(r.start), pageSize, MADV_DONTNEED) == 0, "revoke page");
    wake(page);
    ++invalidations;
  }

  void give(uint32_t page, Op reply, bool keepCopy) {
    // A newly booted primary owns its untouched, demand-zero pages as well.
    if (primary) install(page, zero.data(), false, true);
    protect(page, true);
    queue(reply, page, reinterpret_cast<void*>(range(page).start), pageSize);
    if (!keepCopy) discard(page);
    ++sent;
  }

  // Only the primary grants write access. A recall must be acknowledged before
  // it can change ownership or service a competing writer on the same page.
  void arbitrate(uint32_t page) {
    auto& p = pages[page];
    if (p.recall != HELLO) return;
    if (p.remote != NONE) {
      bool write = p.remote == WRITE;
      if (p.owner == PRIMARY) {
        give(page, write ? GRANT_WRITE : GRANT_READ, !write);
        p.owner = write ? SECONDARY : SHARED;
      } else if (p.owner == SHARED && write) {
        discard(page);
        queue(UPGRADE, page);
        p.owner = SECONDARY;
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

  void onFault() {
    uffd_msg msg{};
    ssize_t n = read(uffd, &msg, sizeof(msg));
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
    check(n == sizeof(msg), "read userfaultfd");
    require(msg.event == UFFD_EVENT_PAGEFAULT, "unexpected userfaultfd event");
    auto offset = msg.arg.pagefault.address - reinterpret_cast<uintptr_t>(base);
    require(offset < length, "fault outside Wasm memory");
    uint32_t page = offset / pageSize;
    auto& p = pages[page];
    Access access = msg.arg.pagefault.flags & (UFFD_PAGEFAULT_FLAG_WRITE | UFFD_PAGEFAULT_FLAG_WP) ? WRITE : READ;
    if (primary) {
      p.local = std::max(p.local, access);
      arbitrate(page);
    } else if (p.owner == SECONDARY || (p.owner == SHARED && access == READ)) {
      wake(page);
    } else if (!p.waiting) {
      queue(access == WRITE ? WANT_WRITE : WANT_READ, page);
      p.waiting = true;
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
        p.remote = op == WANT_WRITE ? WRITE : READ;
      } else {
        require((op == RETURN_WRITE && p.recall == RECALL_WRITE) ||
                (op == RETURN_READ && p.recall == RECALL_READ) ||
                (op == INVALIDATED && p.recall == INVALIDATE), "unexpected recall response");
        if (op == INVALIDATED) protect(page, false);
        else { install(page, data, op == RETURN_READ); ++received; }
        p.owner = op == RETURN_READ ? SHARED : PRIMARY;
        if (p.owner == PRIMARY || p.local == READ) p.local = NONE;
        p.recall = HELLO;
      }
      arbitrate(page);
    } else if (op == RECALL_READ || op == RECALL_WRITE || op == INVALIDATE) {
      if (op == INVALIDATE) {
        require(p.owner == SHARED, "invalidated page without a shared copy");
        discard(page);
        queue(INVALIDATED, page);
      } else {
        require(p.owner == SECONDARY, "recalled page without exclusive ownership");
        give(page, op == RECALL_WRITE ? RETURN_WRITE : RETURN_READ, op == RECALL_READ);
      }
      p.owner = op == RECALL_READ ? SHARED : PRIMARY;
    } else {
      require(p.waiting, "unsolicited page grant");
      p.waiting = false;
      if (op == GRANT_READ || op == GRANT_WRITE) {
        require(p.owner == PRIMARY, "page grant would overwrite resident memory");
        install(page, data, op == GRANT_READ);
        p.owner = op == GRANT_READ ? SHARED : SECONDARY;
        ++received;
      } else if (op == UPGRADE) {
        require(p.owner == SHARED, "upgrading a missing page");
        protect(page, false);
        p.owner = SECONDARY;
      } else {
        require(op == SATISFIED && p.owner != PRIMARY, "unexpected page grant");
        wake(page);
      }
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
      require(op == HELLO || (op >= WANT_READ && op <= QUIESCED), "unknown page frame");
      bool hasData = op == GRANT_READ || op == GRANT_WRITE || op == RETURN_READ || op == RETURN_WRITE;
      size_t len = sizeof(h) + (hasData ? pageSize : op == HELLO ? 3 * sizeof(uint64_t) : 0);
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
      if (finishRequested.load() && !localFinished) {
        queue(QUIESCED, 0);
        localFinished = true;
      }
      if (localFinished && peerFinished && output.empty()) return;
      pollfd p[] = {{stream, short(POLLIN | (output.empty() ? 0 : POLLOUT)), 0},
                    {uffd, POLLIN, 0}, {control, POLLIN, 0}};
      if (poll(p, 3, -1) < 0) { if (errno == EINTR) continue; check(false, "poll"); }
      if (stopping.load()) return;
      require(!(p[0].revents & (POLLERR | POLLNVAL)) &&
              !(p[1].revents & (POLLERR | POLLHUP | POLLNVAL)), "pager descriptor error");
      if (p[0].revents & (POLLIN | POLLHUP)) receive();
      if (p[0].revents & POLLOUT) sendSome();
      if (p[1].revents & POLLIN) onFault();
      if (p[2].revents & POLLIN) { uint64_t tick; check(read(control, &tick, sizeof(tick)) == sizeof(tick), "eventfd"); }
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
      result->Set(c, String::NewFromUtf8Literal(i, "invalidations"), Number::New(i, p->invalidations.load())).Check();
      a.GetReturnValue().Set(result);
    }, External::New(isolate, pager.get())).ToLocalChecked();
    auto handle = Object::New(isolate);
    handle->Set(ctx, String::NewFromUtf8Literal(isolate, "stats"), stats).Check();
    auto close = Function::New(ctx, [](const FunctionCallbackInfo<Value>& a) {
      auto* p = static_cast<Pager*>(a.Data().As<External>()->Value());
      try { a.GetReturnValue().Set(p->finish(a.GetIsolate(), a.GetIsolate()->GetCurrentContext())); }
      catch (const std::exception& e) {
        auto i = a.GetIsolate();
        i->ThrowException(Exception::Error(String::NewFromUtf8(i, e.what()).ToLocalChecked()));
      }
    }, External::New(isolate, pager.get())).ToLocalChecked();
    handle->Set(ctx, String::NewFromUtf8Literal(isolate, "close"), close).Check();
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
