// The guest mapping keeps its V8 address. Only the pager uses the writable alias,
// so replacing a revoked page never exposes partially installed bytes to a vCPU.
#pragma once
class DarwinFaults {
  struct Fault { size_t offset; bool write; int reply; };
  struct sigaction previous[2]{};
  static inline std::atomic<DarwinFaults*> active{};
  static inline std::atomic<unsigned> handlers{};
  static inline std::mutex installation;
  static_assert(decltype(active)::is_always_lock_free && decltype(handlers)::is_always_lock_free);
  static inline struct sigaction chained[2]{};
  int events[2]{-1,-1};
  const GuestMemory& memory;
  const size_t granule;
  std::vector<mach_vm_address_t> aliases;
  std::unordered_multimap<size_t,int> pending;

  static ssize_t sendEvent(int fd, const void* data, size_t size) {
    ssize_t rc;
    do { rc = write(fd, data, size); } while (rc < 0 && errno == EINTR);
    return rc;
  }
  static void trap(int sig, siginfo_t* info, void* context) {
    int saved = errno;
    handlers.fetch_add(1);
    auto* region = active.load();
    uintptr_t addr = reinterpret_cast<uintptr_t>(info->si_addr);
    size_t offset = region ? region->memory.offsetOf(addr) : SIZE_MAX;
    if (offset != SIZE_MAX) {
      int ready[2];
      if (pipe(ready)) _exit(75);
      auto* cpu = static_cast<ucontext_t*>(context)->uc_mcontext;
#if defined(__arm64__)
      bool writing = (cpu->__es.__esr & (1u << 6)) != 0;
#else
      bool writing = (cpu->__es.__err & 2) != 0;
#endif
      Fault f{offset, writing, ready[1]};
      if (sendEvent(region->events[1], &f, sizeof(f)) != sizeof(f)) _exit(75);
      char done;
      ssize_t n;
      do { n = read(ready[0], &done, 1); } while (n < 0 && errno == EINTR);
      if (n != 1) _exit(75);
      close(ready[0]);
      close(ready[1]);
      handlers.fetch_sub(1);
      errno = saved;
      return;
    }
    auto old = chained[sig == SIGBUS ? 0 : 1];
    handlers.fetch_sub(1);
    errno = saved;
    if (old.sa_handler == SIG_DFL || old.sa_handler == SIG_IGN) {
      sigaction(sig, &old, nullptr);
      return;
    }
    if (old.sa_flags & SA_SIGINFO) old.sa_sigaction(sig, info, context);
    else old.sa_handler(sig);
  }

  void* aliasFor(uint32_t page) const {
    size_t offset = size_t(page) * granule;
    const auto& bank = memory.bankAt(offset);
    return reinterpret_cast<void*>(aliases[&bank - memory.banks.data()] + (offset - bank.offset));
  }

  void release(int installed, size_t protectedBanks) {
    for (size_t i = 0; i < protectedBanks; ++i) {
      const auto& bank = memory.banks[i];
      if (mprotect(reinterpret_cast<void*>(bank.start), bank.length, PROT_READ | PROT_WRITE)) _exit(75);
    }
    active.store(nullptr);
    while (handlers.load()) {
      Fault f{};
      if (read(events[0], &f, sizeof(f)) == sizeof(f)) signalReady(f.reply);
      for (auto& entry : pending) signalReady(entry.second);
      pending.clear();
      std::this_thread::yield();
    }
    for (int i = 0; i < installed; ++i) {
      int sig = i == 0 ? SIGBUS : SIGSEGV;
      struct sigaction current{};
      if (sigaction(sig, nullptr, &current) == 0 && (current.sa_flags & SA_SIGINFO) && current.sa_sigaction == trap)
        sigaction(sig, &previous[i], nullptr);
    }
    for (size_t i = 0; i < aliases.size(); ++i)
      if (aliases[i]) mach_vm_deallocate(mach_task_self(), aliases[i], memory.banks[i].length);
    close(events[0]); close(events[1]);
  }

 public:
  DarwinFaults(const GuestMemory& memory, size_t pageSize, bool primary)
      : memory(memory), granule(pageSize), aliases(memory.banks.size()) {
    std::lock_guard lock(installation);
    require(!active.load(), "one coherent guest per macOS pager process");
    check(pipe(events) == 0, "open fault queue");
    int installed = 0;
    size_t protectedBanks = 0;
    try {
      check(fcntl(events[0], F_SETFL, O_NONBLOCK) == 0, "set fault queue nonblocking");
      vm_prot_t cur, max;
      auto task = mach_task_self();
      for (size_t i = 0; i < memory.banks.size(); ++i) {
        const auto& bank = memory.banks[i];
        auto kr = mach_vm_remap(task, &aliases[i], bank.length, 0, VM_FLAGS_ANYWHERE, task, bank.start,
                                false, &cur, &max, VM_INHERIT_NONE);
        require(kr == KERN_SUCCESS, "cannot alias guest memory");
      }
      for (int sig : {SIGBUS, SIGSEGV}) {
        auto& old = previous[installed];
        check(sigaction(sig, nullptr, &old) == 0, "query guest fault handler");
        chained[installed] = old;
        struct sigaction action = old;
        action.sa_flags = SA_SIGINFO | (old.sa_flags & SA_ONSTACK);
        action.sa_sigaction = trap;
        check(sigaction(sig, &action, nullptr) == 0, "register guest fault handler");
        ++installed;
      }
      active.store(this);
      if (!primary) {
        for (const auto& bank : memory.banks) {
          check(mprotect(reinterpret_cast<void*>(bank.start), bank.length, PROT_NONE) == 0, "revoke secondary memory");
          ++protectedBanks;
        }
      }
    } catch (...) {
      release(installed, protectedBanks);
      throw;
    }
  }
  ~DarwinFaults() {
    std::lock_guard lock(installation);
    release(2, memory.banks.size());
  }
  static bool supported() {
    const size_t page = sysconf(_SC_PAGESIZE);
    void* base = mmap(nullptr, page, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
    if (base == MAP_FAILED) return false;
    mach_vm_address_t alias = 0;
    vm_prot_t cur, max;
    bool ok = mach_vm_remap(mach_task_self(), &alias, page, 0, VM_FLAGS_ANYWHERE, mach_task_self(),
      reinterpret_cast<uintptr_t>(base), false, &cur, &max, VM_INHERIT_NONE) == KERN_SUCCESS;
    if (ok) {
      ok = mprotect(base, page, PROT_NONE) == 0;
      if (ok) {
        *reinterpret_cast<volatile uint8_t*>(alias) = 71;
        ok = mprotect(base, page, PROT_READ) == 0 && *static_cast<volatile uint8_t*>(base) == 71;
      }
      mach_vm_deallocate(mach_task_self(), alias, page);
    }
    munmap(base, page);
    return ok;
  }
  static void signalReady(int fd) {
    char ready = 1;
    if (sendEvent(fd, &ready, 1) != 1) _exit(75);
  }
  int descriptor() const { return events[0]; }
  bool next(size_t& offset, bool& writing) {
    Fault f{};
    ssize_t n = read(events[0], &f, sizeof(f));
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return false;
    check(n == sizeof(f), "read guest fault");
    offset = f.offset;
    writing = f.write;
    pending.emplace(offset / granule, f.reply);
    return true;
  }
  void wake(uint32_t page) {
    auto [first,last] = pending.equal_range(page);
    for (auto i = first; i != last; ++i) signalReady(i->second);
    pending.erase(first,last);
  }
  void protect(uint32_t page, int protection) {
    check(mprotect(reinterpret_cast<void*>(memory.address(size_t(page) * granule)), granule, protection) == 0,
          "change guest page permissions");
    wake(page);
  }
  void discard(uint32_t page) {
    protect(page, PROT_NONE);
    check(madvise(aliasFor(page), granule, MADV_FREE) == 0,
          "release revoked guest page");
  }
  void install(uint32_t page, const void* data, bool readOnly) {
    memcpy(aliasFor(page), data, granule);
    protect(page, readOnly ? PROT_READ : PROT_READ | PROT_WRITE);
  }
};
