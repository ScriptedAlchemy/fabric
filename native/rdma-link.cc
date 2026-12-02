#include <infiniband/verbs.h>
#include <arpa/inet.h>
#include <fcntl.h>
#include <poll.h>
#include <sched.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include <algorithm>
#include <cerrno>
#include <charconv>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <string>
#include <vector>

namespace {
constexpr unsigned depth = 16, block = 128 * 1024;
void need(bool ok, const char* what) {
  if (!ok) { std::fprintf(stderr, "rdma-link: %s (%s)\n", what, std::strerror(errno)); std::exit(1); }
}

int localSocket(const char* role, const std::string& path) {
  sockaddr_un addr{};
  need(!path.empty() && path[0] == '/' && path.size() < sizeof(addr.sun_path), "absolute UNIX socket path");
  struct stat dir{};
  need(lstat(path.substr(0, path.rfind('/')).c_str(), &dir) == 0 && S_ISDIR(dir.st_mode) &&
       dir.st_uid == getuid() && !(dir.st_mode & 077), "owner-only socket directory");
  addr.sun_family = AF_UNIX;
  std::strcpy(addr.sun_path, path.c_str());
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  need(fd >= 0, "socket");
  if (std::strcmp(role, "connect") == 0) {
    struct stat peer{};
    need(lstat(path.c_str(), &peer) == 0 && S_ISSOCK(peer.st_mode) && peer.st_uid == getuid(), "peer socket");
    need(connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0, "connect");
    return fd;
  }
  need(std::strcmp(role, "listen") == 0, "expected listen or connect");
  need(bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0 && listen(fd, 1) == 0, "bind/listen");
  pollfd pending[] = {{fd, POLLIN, 0}, {STDIN_FILENO, POLLIN, 0}};
  need(poll(pending, 2, -1) > 0 && !pending[1].revents, "control session while accepting");
  int stream = accept4(fd, nullptr, nullptr, SOCK_CLOEXEC);
  need(stream >= 0, "accept");
  close(fd);
  need(unlink(path.c_str()) == 0, "remove socket");
  return stream;
}

struct Link {
  ibv_context *ctx;
  ibv_pd *pd;
  ibv_comp_channel *events;
  ibv_cq *cq;
  ibv_qp *qp;
  ibv_mr *mr;
  unsigned inlineBytes;
  std::vector<unsigned char> bytes = std::vector<unsigned char>(depth * 2 * block);
  std::vector<unsigned> available;
  struct Ready { unsigned id, length, offset; };
  std::deque<Ready> ready;
  bool localEof = false, peerEof = false;
  uint64_t txBytes = 0, rxBytes = 0;

  Link(const char* name, unsigned port, unsigned index) {
    auto list = ibv_get_device_list(nullptr);
    need(list, "device list");
    ibv_device* dev = nullptr;
    for (auto entry = list; *entry; ++entry)
      if (std::strcmp(ibv_get_device_name(*entry), name) == 0) dev = *entry;
    need(dev, "RDMA device");
    ctx = ibv_open_device(dev);
    ibv_free_device_list(list);
    need(ctx, "open RDMA device");
    ibv_port_attr limits{};
    need(ibv_query_port(ctx, port, &limits) == 0 && limits.state == IBV_PORT_ACTIVE, "active RDMA port");
    ibv_gid gid{};
    need(ibv_query_gid(ctx, port, index, &gid) == 0, "local GID");
    pd = ibv_alloc_pd(ctx);
    events = ibv_create_comp_channel(ctx);
    need(pd && events, "protection domain and event channel");
    // Independent Fabric channels otherwise all deliver interrupts on vector zero.
    int cpu = sched_getcpu();
    int vector = cpu >= 0 && ctx->num_comp_vectors > 0 ? cpu % ctx->num_comp_vectors : 0;
    cq = ibv_create_cq(ctx, depth * 2 + 4, nullptr, events, vector);
    need(cq && ibv_req_notify_cq(cq, 0) == 0, "arm completion queue");
    ibv_modify_cq_attr attr{};
    attr.attr_mask = IBV_CQ_ATTR_MODERATE;
    attr.moderate.cq_count = 1;
    const bool immediateEvents = ibv_modify_cq(cq, &attr) == 0;
    mr = ibv_reg_mr(pd, bytes.data(), bytes.size(), IBV_ACCESS_LOCAL_WRITE);
    need(mr, "register local staging buffers");
    ibv_qp_init_attr init{};
    init.send_cq = init.recv_cq = cq;
    init.qp_type = IBV_QPT_RC;
    init.cap.max_send_wr = init.cap.max_recv_wr = depth;
    init.cap.max_send_sge = init.cap.max_recv_sge = 1;
    auto withInline = init;
    withInline.cap.max_inline_data = 64;
    qp = ibv_create_qp(pd, &withInline);
    inlineBytes = qp ? withInline.cap.max_inline_data : 0;
    if (!qp) qp = ibv_create_qp(pd, &init);
    need(qp, "create reliable connected queue pair");
    ibv_qp_attr a{};
    a.qp_state = IBV_QPS_INIT; a.port_num = port;
    need(ibv_modify_qp(qp, &a, IBV_QP_STATE | IBV_QP_PKEY_INDEX | IBV_QP_PORT | IBV_QP_ACCESS_FLAGS) == 0, "initialize QP");
    for (unsigned i = 0; i < depth; ++i) { postReceive(i); available.push_back(i + depth); }
    unsigned psn;
    need(getrandom(&psn, sizeof(psn), 0) == sizeof(psn), "queue starting sequence");
    psn &= 0xffffff;
    char local[INET6_ADDRSTRLEN], remote[INET6_ADDRSTRLEN], line[128];
    need(inet_ntop(AF_INET6, gid.raw, local, sizeof(local)), "format GID");
    std::printf("%u %u %u %s\n", qp->qp_num, psn, unsigned(limits.active_mtu), local);
    std::fflush(stdout);
    // stdin/stdout exchange queue coordinates only over the operator's authenticated SSH connection.
    unsigned qpn, seq, mtu;
    need(std::fgets(line, sizeof(line), stdin) && std::sscanf(line, "%u %u %u %45s", &qpn, &seq, &mtu, remote) == 4 &&
         qpn && qpn <= 0xffffff && seq <= 0xffffff && mtu >= IBV_MTU_256 && mtu <= IBV_MTU_4096, "peer coordinates");
    a = {};
    a.qp_state = IBV_QPS_RTR; a.path_mtu = static_cast<ibv_mtu>(std::min(mtu, unsigned(limits.active_mtu)));
    a.dest_qp_num = qpn; a.rq_psn = seq; a.min_rnr_timer = 12;
    a.ah_attr.port_num = port; a.ah_attr.is_global = 1; a.ah_attr.grh.sgid_index = index; a.ah_attr.grh.hop_limit = 1;
    need(inet_pton(AF_INET6, remote, a.ah_attr.grh.dgid.raw) == 1, "peer GID");
    need(ibv_modify_qp(qp, &a, IBV_QP_STATE | IBV_QP_AV | IBV_QP_PATH_MTU | IBV_QP_DEST_QPN |
         IBV_QP_RQ_PSN | IBV_QP_MAX_DEST_RD_ATOMIC | IBV_QP_MIN_RNR_TIMER) == 0, "connect receive queue");
    a = {}; a.qp_state = IBV_QPS_RTS; a.timeout = 16; a.retry_cnt = 7; a.rnr_retry = 7; a.sq_psn = psn;
    need(ibv_modify_qp(qp, &a, IBV_QP_STATE | IBV_QP_TIMEOUT | IBV_QP_RETRY_CNT | IBV_QP_RNR_RETRY |
         IBV_QP_SQ_PSN | IBV_QP_MAX_QP_RD_ATOMIC) == 0, "connect send queue");
    std::fprintf(stderr, "RDMA connected %s -> %s\n", local, remote);
    std::fprintf(stderr, "RDMA vector %d, inline %u bytes, immediate completion events %s\n", vector, inlineBytes, immediateEvents ? "enabled" : "unavailable");
  }

  ibv_sge segment(unsigned id, unsigned length) {
    return {reinterpret_cast<uintptr_t>(bytes.data() + size_t(id) * block), length, mr->lkey};
  }
  void postReceive(unsigned id) {
    auto s = segment(id, block);
    ibv_recv_wr w{}, *bad;
    w.wr_id = id; w.sg_list = &s; w.num_sge = 1;
    need(ibv_post_recv(qp, &w, &bad) == 0, "post receive");
  }
  void sendFrom(int fd) {
    unsigned id = available.back();
    ssize_t n = recv(fd, bytes.data() + size_t(id) * block, block, MSG_DONTWAIT);
    if (n == -1 && (errno == EAGAIN || errno == EINTR)) return;
    need(n >= 0, "read local page stream");
    available.pop_back();
    auto s = segment(id, n);
    ibv_send_wr w{}, *bad;
    w.wr_id = id; w.sg_list = &s; w.num_sge = n ? 1 : 0; w.opcode = IBV_WR_SEND; w.send_flags = IBV_SEND_SIGNALED;
    if (n > 0 && n <= inlineBytes) w.send_flags |= IBV_SEND_INLINE;
    need(ibv_post_send(qp, &w, &bad) == 0, "post send");
    localEof = !n; txBytes += n;
  }
  void completions() {
    ibv_wc completions[depth * 2];
    int n;
    while ((n = ibv_poll_cq(cq, depth * 2, completions)) > 0) {
      for (int j = 0; j < n; ++j) {
        const auto& wc = completions[j];
        if (wc.status != IBV_WC_SUCCESS) {
          std::fprintf(stderr, "RDMA completion: %s\n", ibv_wc_status_str(wc.status)); std::exit(1);
        }
        if (wc.opcode == IBV_WC_SEND) available.push_back(wc.wr_id);
        else {
          need(wc.opcode == IBV_WC_RECV && wc.wr_id < depth && wc.byte_len <= block, "unexpected receive");
          ready.push_back({unsigned(wc.wr_id), wc.byte_len, 0});
        }
      }
    }
    need(n >= 0, "read completion queue");
  }
  void writeTo(int fd) {
    auto& part = ready.front();
    need(!peerEof, "data after end of stream");
    if (part.length == 0) {
      shutdown(fd, SHUT_WR); peerEof = true;
    } else {
      auto* p = bytes.data() + size_t(part.id) * block + part.offset;
      ssize_t n = send(fd, p, part.length - part.offset, MSG_DONTWAIT | MSG_NOSIGNAL);
      if (n == -1 && (errno == EAGAIN || errno == EINTR)) return;
      need(n > 0, "write local page stream");
      rxBytes += n;
      part.offset += n;
      if (part.offset < part.length) return;
      postReceive(part.id);
    }
    ready.pop_front();
  }
  void bridge(int fd, unsigned spinUs) {
    using Clock = std::chrono::steady_clock;
    auto deadline = Clock::time_point::min();
    while (!(localEof && peerEof && ready.empty() && available.size() == depth)) {
      bool wasEmpty = ready.empty();
      completions();
      if (wasEmpty && !ready.empty()) {
        writeTo(fd);
        if (spinUs) deadline = Clock::now() + std::chrono::microseconds(spinUs);
      }
      if (localEof && peerEof && ready.empty() && available.size() == depth) break;
      short io = (!localEof && !available.empty() ? POLLIN : 0) | (!ready.empty() ? POLLOUT : 0);
      pollfd fds[] = {{events->fd, POLLIN, 0}, {io ? fd : -1, io, 0}, {STDIN_FILENO, POLLIN, 0}};
      // Fresh page requests often produce an immediate reply. Poll briefly after
      // useful work so these replies can bypass interrupt moderation.
      bool spinning = spinUs && Clock::now() < deadline;
      int n = poll(fds, 3, spinning ? 0 : -1);
      if (!n) continue;
      if (n < 0 && errno == EINTR) continue;
      need(n > 0 && !fds[2].revents, "live SSH control session");
      if (fds[0].revents) {
        ibv_cq* fired; void* ctx;
        need(ibv_get_cq_event(events, &fired, &ctx) == 0 && fired == cq, "completion event");
        ibv_ack_cq_events(cq, 1);
        need(ibv_req_notify_cq(cq, 0) == 0, "rearm completions");
      }
      if (spinUs && fds[1].revents) deadline = Clock::now() + std::chrono::microseconds(spinUs);
      if ((io & POLLIN) && (fds[1].revents & (POLLIN | POLLHUP | POLLERR))) sendFrom(fd);
      if ((io & POLLOUT) && (fds[1].revents & (POLLOUT | POLLHUP | POLLERR))) writeTo(fd);
    }
    std::fprintf(stderr, "RDMA stream sent %llu received %llu bytes\n",
      (unsigned long long)txBytes, (unsigned long long)rxBytes);
  }
  ~Link() {
    ibv_destroy_qp(qp); ibv_dereg_mr(mr); ibv_destroy_cq(cq);
    ibv_destroy_comp_channel(events); ibv_dealloc_pd(pd); ibv_close_device(ctx);
  }
};
}
int main(int argc, char** argv) {
  need(argc == 6 || argc == 7, "rdma-link listen|connect UNIX_SOCKET RDMA_DEVICE PORT GID_INDEX [POLL_MICROSECONDS]");
  unsigned spinUs = 0;
  if (argc == 7) {
    const char* end = argv[6] + std::strlen(argv[6]);
    auto parsed = std::from_chars(argv[6], end, spinUs);
    need(parsed.ec == std::errc{} && parsed.ptr == end && spinUs <= 100, "poll budget must be 0..100 microseconds");
  }
  unsigned port, index;
  need(std::sscanf(argv[4], "%u", &port) == 1 && port && port <= 255 &&
       std::sscanf(argv[5], "%u", &index) == 1 && index <= 255, "port and GID index");
  Link link(argv[3], port, index);
  int fd = localSocket(argv[1], argv[2]);
  link.bridge(fd, spinUs); close(fd);
}
