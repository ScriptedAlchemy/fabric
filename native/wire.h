// The pager's byte stream to its peer. Every transport is reliable and in
// order, and never blocks: the pager thread polls it between page faults.
//   SocketWire  a connected kernel stream socket (TCP, UNIX, or a TLS relay)
//   VerbsWire   RDMA reliable-connected SEND/RECV inside this thread, with no
//               bridge process, socket or interrupt on the fast path
#pragma once

#include <arpa/inet.h>
#include <fcntl.h>

#include <sys/socket.h>
#include <sys/uio.h>
#include <unistd.h>

#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <deque>
#include <stdexcept>
#include <string>
#include <system_error>
#include <vector>

// Built without libibverbs (or with -DUNKERNEL_NO_VERBS) the pager keeps only
// the socket transport, and negotiation leaves pages on the bridge or TCP/TLS.
#if defined(__linux__) && __has_include(<infiniband/verbs.h>) && !defined(UNKERNEL_NO_VERBS)
#include <sys/random.h>
#include <infiniband/verbs.h>
#define UNKERNEL_VERBS 1
#endif

class Wire {
 public:
  std::atomic<uint64_t> txBytes{0}, rxBytes{0};
  virtual ~Wire() = default;
  // Readable when input may have arrived (after arm() for RDMA).
  virtual int fd() const = 0;
  // Whether a blocked sender should also wait for fd() to become writable.
  virtual bool pollsOutput() const { return false; }
  // Harvest transport completions. Cheap enough to call on every iteration.
  virtual void pump() {}
  // Append received bytes to `into`. 0 means none yet. Throws on disconnect.
  virtual size_t receive(std::vector<uint8_t>& into) = 0;
  // Queue bytes from the front of `vectors`; returns how many were accepted,
  // possibly fewer than offered. 0 means the transport is full for now.
  virtual size_t send(const iovec* vectors, size_t count) = 0;
  // Prepare to sleep in poll(). False means input raced in: do not sleep.
  virtual bool arm() { return true; }
  // Called after poll() reported fd() readable.
  virtual void woke() {}
  // How long to sleep before probe(), in milliseconds; -1 sleeps until woken.
  virtual int idleProbeMs() const { return -1; }
  // Exchange nothing with the peer, so a lost peer surfaces as an error.
  virtual void probe() {}
  // Microseconds to keep polling after activity before sleeping.
  virtual unsigned defaultPollUs() const = 0;
  virtual const char* kind() const = 0;
};

class SocketWire final : public Wire {
  int stream;
  std::vector<uint8_t> scratch = std::vector<uint8_t>(128 * 1024);
 public:
  explicit SocketWire(int peer) : stream(fcntl(peer, F_DUPFD_CLOEXEC, 3)) {
    if (stream < 0) throw std::system_error(errno, std::generic_category(), "duplicate pager socket");
    int type;
    socklen_t n = sizeof(type);
    sockaddr_storage address{};
    socklen_t length = sizeof(address);
    if (getsockopt(stream, SOL_SOCKET, SO_TYPE, &type, &n) != 0 || type != SOCK_STREAM ||
        getpeername(stream, reinterpret_cast<sockaddr*>(&address), &length) != 0) {
      close(stream);
      throw std::runtime_error("pager requires a dedicated connected stream socket");
    }
  }
  ~SocketWire() override { close(stream); }
  int fd() const override { return stream; }
  bool pollsOutput() const override { return true; }
  size_t receive(std::vector<uint8_t>& into) override {
    ssize_t n = recv(stream, scratch.data(), scratch.size(), MSG_DONTWAIT);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return 0;
    if (n < 0) throw std::system_error(errno, std::generic_category(), "recv");
    if (n == 0) throw std::runtime_error("page peer disconnected");
    into.insert(into.end(), scratch.data(), scratch.data() + n);
    rxBytes.fetch_add(n, std::memory_order_relaxed);
    return n;
  }
  size_t send(const iovec* vectors, size_t count) override {
    msghdr message{};
    message.msg_iov = const_cast<iovec*>(vectors);
    message.msg_iovlen = count;
    ssize_t n = count == 1 ? ::send(stream, vectors[0].iov_base, vectors[0].iov_len, MSG_NOSIGNAL | MSG_DONTWAIT)
                           : sendmsg(stream, &message, MSG_NOSIGNAL | MSG_DONTWAIT);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return 0;
    if (n <= 0) throw std::system_error(errno, std::generic_category(), "send");
    txBytes.fetch_add(n, std::memory_order_relaxed);
    return n;
  }
  // A socket wake-up costs a syscall and a scheduler round trip, so a short
  // spin after activity catches the reply to a request just sent.
  unsigned defaultPollUs() const override { return 50; }
  const char* kind() const override { return "socket"; }
};

#ifdef UNKERNEL_VERBS
class VerbsWire final : public Wire {
  static constexpr unsigned depth = 32, block = 128 * 1024;
  static constexpr char magic[16] = "UKFABRIC-DIRECT";
  // Zero-length messages carry no stream bytes; their immediate value says why.
  static constexpr uint32_t keepalive = 1, endOfStream = 2;
  ibv_context* ctx = nullptr;
  ibv_pd* pd = nullptr;
  ibv_comp_channel* events = nullptr;
  ibv_cq* cq = nullptr;
  ibv_qp* qp = nullptr;
  ibv_mr* mr = nullptr;
  // Blocks [0, depth) receive, [depth, 2 * depth) send.
  std::vector<uint8_t> bytes = std::vector<uint8_t>(size_t(depth) * 2 * block);
  std::vector<unsigned> freeSend;
  struct Ready { unsigned id, length; };
  std::deque<Ready> ready;
  unsigned port, gidIndex, inlineBytes = 0, activeMtu = 0;
  uint64_t harvested = 0;
  bool connected = false, peerEof = false;
  std::string localGid;

  [[noreturn]] void fail(const char* what) const {
    throw std::runtime_error(std::string("RDMA ") + what + ": " + std::strerror(errno));
  }
  void need(bool ok, const char* what) const { if (!ok) fail(what); }
  ibv_sge segment(unsigned id, unsigned length) {
    return {reinterpret_cast<uintptr_t>(bytes.data() + size_t(id) * block), length, mr->lkey};
  }
  void postReceive(unsigned id) {
    auto s = segment(id, block);
    ibv_recv_wr w{}, *bad;
    w.wr_id = id; w.sg_list = &s; w.num_sge = 1;
    need(ibv_post_recv(qp, &w, &bad) == 0, "post receive");
  }
  bool signal(uint32_t meaning) {
    if (freeSend.empty()) return false;
    ibv_send_wr w{}, *bad;
    w.wr_id = freeSend.back(); w.opcode = IBV_WR_SEND_WITH_IMM; w.send_flags = IBV_SEND_SIGNALED;
    w.imm_data = htonl(meaning);
    need(ibv_post_send(qp, &w, &bad) == 0, "post signal");
    freeSend.pop_back();
    return true;
  }
  void release() {
    if (qp) ibv_destroy_qp(qp);
    if (mr) ibv_dereg_mr(mr);
    if (cq) ibv_destroy_cq(cq);
    if (events) ibv_destroy_comp_channel(events);
    if (pd) ibv_dealloc_pd(pd);
    if (ctx) ibv_close_device(ctx);
    qp = nullptr; mr = nullptr; cq = nullptr; events = nullptr; pd = nullptr; ctx = nullptr;
  }

 public:
  VerbsWire(const char* device, unsigned port, unsigned gidIndex) : port(port), gidIndex(gidIndex) {
    try {
      auto list = ibv_get_device_list(nullptr);
      need(list, "device list");
      ibv_device* dev = nullptr;
      for (auto entry = list; *entry; ++entry)
        if (std::strcmp(ibv_get_device_name(*entry), device) == 0) dev = *entry;
      if (dev) ctx = ibv_open_device(dev);
      ibv_free_device_list(list);
      if (!ctx) throw std::runtime_error(std::string("No RDMA device ") + device);
      ibv_port_attr limits{};
      need(ibv_query_port(ctx, port, &limits) == 0, "query port");
      if (limits.state != IBV_PORT_ACTIVE) throw std::runtime_error("RDMA port is not active");
      activeMtu = limits.active_mtu;
      ibv_gid gid{};
      need(ibv_query_gid(ctx, port, gidIndex, &gid) == 0, "local GID");
      char text[INET6_ADDRSTRLEN];
      need(inet_ntop(AF_INET6, gid.raw, text, sizeof(text)), "format GID");
      localGid = text;
      pd = ibv_alloc_pd(ctx);
      events = ibv_create_comp_channel(ctx);
      need(pd && events, "protection domain and event channel");
      int flags = fcntl(events->fd, F_GETFL);
      need(flags >= 0 && fcntl(events->fd, F_SETFL, flags | O_NONBLOCK) == 0, "nonblocking event channel");
      cq = ibv_create_cq(ctx, depth * 2 + 4, nullptr, events, 0);
      need(cq, "completion queue");
      mr = ibv_reg_mr(pd, bytes.data(), bytes.size(), IBV_ACCESS_LOCAL_WRITE);
      need(mr, "register staging buffers");
      ibv_qp_init_attr init{};
      init.send_cq = init.recv_cq = cq;
      init.qp_type = IBV_QPT_RC;
      init.cap.max_send_wr = init.cap.max_recv_wr = depth;
      init.cap.max_send_sge = init.cap.max_recv_sge = 1;
      // Page requests are a few bytes: inline them into the work request.
      auto withInline = init;
      withInline.cap.max_inline_data = 64;
      qp = ibv_create_qp(pd, &withInline);
      inlineBytes = qp ? withInline.cap.max_inline_data : 0;
      if (!qp) qp = ibv_create_qp(pd, &init);
      need(qp, "create reliable connected queue pair");
      ibv_qp_attr a{};
      a.qp_state = IBV_QPS_INIT; a.port_num = port;
      need(ibv_modify_qp(qp, &a, IBV_QP_STATE | IBV_QP_PKEY_INDEX | IBV_QP_PORT | IBV_QP_ACCESS_FLAGS) == 0, "initialize QP");
      for (unsigned i = 0; i < depth; ++i) { postReceive(i); freeSend.push_back(i + depth); }
      if (getrandom(&psn, sizeof(psn), 0) != sizeof(psn)) fail("queue starting sequence");
      psn &= 0xffffff;
    } catch (...) {
      release();
      throw;
    }
  }
  ~VerbsWire() override {
    if (connected && !freeSend.empty()) {
      // Deliver what is queued, then tell the peer the stream has ended.
      try {
        signal(endOfStream);
        auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(500);
        while (freeSend.size() < depth && std::chrono::steady_clock::now() < deadline) pump();
      } catch (...) {}
    }
    release();
  }

  unsigned psn = 0;
  // "qpn psn mtu gid", the same line the rdma-link bridge exchanges.
  std::string local() const {
    char line[160];
    std::snprintf(line, sizeof(line), "%u %u %u %s", qp->qp_num, psn, activeMtu, localGid.c_str());
    return line;
  }

  void connect(const char* coordinates) {
    unsigned qpn, seq, mtu;
    char remote[INET6_ADDRSTRLEN + 1];
    if (std::sscanf(coordinates, "%u %u %u %45s", &qpn, &seq, &mtu, remote) != 4 || !qpn || qpn > 0xffffff ||
        seq > 0xffffff || mtu < IBV_MTU_256 || mtu > IBV_MTU_4096) throw std::runtime_error("Malformed RDMA peer coordinates");
    ibv_qp_attr a{};
    a.qp_state = IBV_QPS_RTR; a.path_mtu = static_cast<ibv_mtu>(std::min(mtu, activeMtu));
    a.dest_qp_num = qpn; a.rq_psn = seq; a.min_rnr_timer = 1;
    a.ah_attr.port_num = port; a.ah_attr.is_global = 1; a.ah_attr.grh.sgid_index = gidIndex; a.ah_attr.grh.hop_limit = 1;
    if (inet_pton(AF_INET6, remote, a.ah_attr.grh.dgid.raw) != 1) throw std::runtime_error("Malformed RDMA peer GID");
    need(ibv_modify_qp(qp, &a, IBV_QP_STATE | IBV_QP_AV | IBV_QP_PATH_MTU | IBV_QP_DEST_QPN |
         IBV_QP_RQ_PSN | IBV_QP_MAX_DEST_RD_ATOMIC | IBV_QP_MIN_RNR_TIMER) == 0, "connect receive queue");
    // timeout 14 is about 67 ms per retry: a lost peer fails a send within a second.
    a = {}; a.qp_state = IBV_QPS_RTS; a.timeout = 14; a.retry_cnt = 7; a.rnr_retry = 7; a.sq_psn = psn;
    need(ibv_modify_qp(qp, &a, IBV_QP_STATE | IBV_QP_TIMEOUT | IBV_QP_RETRY_CNT | IBV_QP_RNR_RETRY |
         IBV_QP_SQ_PSN | IBV_QP_MAX_QP_RD_ATOMIC) == 0, "connect send queue");
    connected = true;
  }

  // Prove the queue pair carries bytes both ways before any guest state
  // depends on it. Both hosts call this after connect().
  bool handshake(unsigned timeoutMs) {
    iovec hello{const_cast<char*>(magic), sizeof(magic)};
    if (!send(&hello, 1)) return false;
    std::vector<uint8_t> answer;
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (answer.size() < sizeof(magic)) {
      pump();
      if (!receive(answer)) {
        if (std::chrono::steady_clock::now() >= deadline) return false;
        usleep(50);
      }
    }
    return answer.size() == sizeof(magic) && std::memcmp(answer.data(), magic, sizeof(magic)) == 0;
  }

  int fd() const override { return events->fd; }
  void pump() override {
    ibv_wc completions[depth];
    int n;
    while ((n = ibv_poll_cq(cq, depth, completions)) > 0) {
      for (int j = 0; j < n; ++j) {
        const auto& wc = completions[j];
        if (wc.status != IBV_WC_SUCCESS)
          throw std::runtime_error(std::string("page peer lost: RDMA ") + ibv_wc_status_str(wc.status));
        ++harvested;
        if (wc.opcode == IBV_WC_SEND) freeSend.push_back(wc.wr_id);
        else if (wc.opcode == IBV_WC_RECV && wc.wr_id < depth && wc.byte_len <= block) {
          if (wc.byte_len) ready.push_back({unsigned(wc.wr_id), wc.byte_len});
          else {
            if (!(wc.wc_flags & IBV_WC_WITH_IMM)) throw std::runtime_error("unexpected empty RDMA message");
            if (ntohl(wc.imm_data) == endOfStream) peerEof = true;
            postReceive(wc.wr_id);
          }
        } else throw std::runtime_error("unexpected RDMA completion");
      }
    }
    if (n < 0) fail("read completion queue");
  }
  size_t receive(std::vector<uint8_t>& into) override {
    if (ready.empty()) {
      if (peerEof) throw std::runtime_error("page peer disconnected");
      return 0;
    }
    auto part = ready.front();
    ready.pop_front();
    auto* from = bytes.data() + size_t(part.id) * block;
    into.insert(into.end(), from, from + part.length);
    postReceive(part.id);
    rxBytes.fetch_add(part.length, std::memory_order_relaxed);
    return part.length;
  }
  // Several queued frames share one message, up to a block.
  size_t send(const iovec* vectors, size_t count) override {
    if (freeSend.empty()) {
      pump();
      if (freeSend.empty()) return 0;
    }
    unsigned id = freeSend.back();
    auto* into = bytes.data() + size_t(id) * block;
    size_t n = 0;
    for (size_t i = 0; i < count && n < block; ++i) {
      size_t part = std::min<size_t>(vectors[i].iov_len, block - n);
      std::memcpy(into + n, vectors[i].iov_base, part);
      n += part;
    }
    auto s = segment(id, n);
    ibv_send_wr w{}, *bad;
    w.wr_id = id; w.sg_list = &s; w.num_sge = 1; w.opcode = IBV_WR_SEND; w.send_flags = IBV_SEND_SIGNALED;
    if (n <= inlineBytes) w.send_flags |= IBV_SEND_INLINE;
    need(ibv_post_send(qp, &w, &bad) == 0, "post send");
    freeSend.pop_back();
    txBytes.fetch_add(n, std::memory_order_relaxed);
    return n;
  }
  bool arm() override {
    need(ibv_req_notify_cq(cq, 0) == 0, "arm completion queue");
    // A completion that arrived before arming raises no event, and a freed
    // send slot may be what queued output was waiting for.
    auto before = harvested;
    pump();
    return harvested == before && !peerEof;
  }
  // A peer that died holds no queue pair, so this send fails within a second
  // and pump() reports the loss. A healthy peer discards it.
  int idleProbeMs() const override { return 1000; }
  void probe() override { signal(keepalive); }
  void woke() override {
    ibv_cq* fired; void* context;
    unsigned count = 0;
    while (ibv_get_cq_event(events, &fired, &context) == 0) ++count;
    if (count) ibv_ack_cq_events(cq, count);
  }
  // One request and its page answer take about 10 microseconds on a direct
  // link, so stay on the queue between a guest's faults and sleep when idle.
  unsigned defaultPollUs() const override { return 200; }
  const char* kind() const override { return "rdma-direct"; }
};
#endif
