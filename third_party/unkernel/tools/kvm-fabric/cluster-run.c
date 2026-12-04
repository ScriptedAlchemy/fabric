#define _GNU_SOURCE
#include "board.h"
#include "clock.h"
#include "coherence.h"
#include "tlbi.h"
#include "vcpu.h"

#include <errno.h>
#include <linux/psci.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

/* Both connected streams are supplied by the authenticated fabric link launcher. */
enum { RAM_LINK = 3, CONTROL = 4, NCPU = 40, SPLIT = 20, CONTROL_VERSION = 3 };
static const uint64_t primary_cpu_mask = (UINT64_C(1) << SPLIT) - 1;
static const uint64_t peer_cpu_mask = ((UINT64_C(1) << NCPU) - 1) ^ ((UINT64_C(1) << SPLIT) - 1);
enum operation { READY = 1, START, AFFINITY, SGI, TLBI, UART, STOP, REPLY };
struct frame {
    uint64_t op, a, b, c, d;
};
static struct fabric_kvm vm;
static struct fabric_tlbi tlbi;
static struct fabric_sgi_controller sgi;
static struct fabric_uart uart;
static struct fabric_vcpu cpus[NCPU];
static uint64_t mpidrs[NCPU];
static bool primary, online[NCPU], replied;
static atomic_bool has_remote;
static atomic_uint guest_features;
static uint64_t response, ram_end;
static const uint64_t affinity_bits = UINT64_C(0xff00ffffff);
static pthread_mutex_t cpu_lock = PTHREAD_MUTEX_INITIALIZER, uart_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t tx = PTHREAD_MUTEX_INITIALIZER, rpc = PTHREAD_MUTEX_INITIALIZER,
                       rx = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cpu_ready = PTHREAD_COND_INITIALIZER, uart_space = PTHREAD_COND_INITIALIZER,
                      got_reply = PTHREAD_COND_INITIALIZER;

static void die(const char *name) {
    perror(name);
    _exit(1);
}
static void board_check(int n, const char *name) {
    if (n < 0) {
        errno = -n;
        die(name);
    }
}
static bool local(unsigned cpu) { return (cpu < SPLIT) == primary; }

static void transfer(struct frame *f, bool send_frame) {
    size_t done = 0;
    if (send_frame)
        pthread_mutex_lock(&tx);
    while (done < sizeof(*f)) {
        char *p = (char *)f + done;
        ssize_t n = send_frame ? send(CONTROL, p, sizeof(*f) - done, MSG_NOSIGNAL)
                               : recv(CONTROL, p, sizeof(*f) - done, 0);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0) {
            if (!n)
                errno = ECONNRESET;
            die("fabric control stream");
        }
        done += n;
    }
    if (send_frame)
        pthread_mutex_unlock(&tx);
}

static uint64_t call(struct frame f) {
    pthread_mutex_lock(&rpc);
    pthread_mutex_lock(&rx);
    replied = false;
    transfer(&f, true);
    while (!replied)
        pthread_cond_wait(&got_reply, &rx);
    uint64_t value = response;
    pthread_mutex_unlock(&rx);
    pthread_mutex_unlock(&rpc);
    return value;
}

static int start_cpu(unsigned id, uint64_t entry, uint64_t ctx) {
    if (id >= NCPU || !local(id))
        return PSCI_RET_INVALID_PARAMS;
    if (entry < FABRIC_RAM_BASE || entry >= ram_end || (entry & 3))
        return PSCI_RET_INVALID_ADDRESS;
    pthread_mutex_lock(&cpu_lock);
    int status = PSCI_RET_ALREADY_ON;
    if (!online[id]) {
        if (fabric_vcpu_boot(&cpus[id], entry, ctx) < 0)
            die("start vCPU");
        online[id] = true;
        pthread_cond_broadcast(&cpu_ready);
        status = PSCI_RET_SUCCESS;
        fprintf(stderr, "native vCPU %u started\n", id);
    }
    pthread_mutex_unlock(&cpu_lock);
    return status;
}

static int local_affinity(uint64_t target, unsigned level) {
    uint64_t mask = affinity_bits & (UINT64_MAX << (level * 8));
    int result = PSCI_RET_INVALID_PARAMS;
    pthread_mutex_lock(&cpu_lock);
    for (unsigned i = 0; i < NCPU; ++i) {
        if (!local(i) || ((mpidrs[i] ^ target) & mask))
            continue;
        result = online[i] ? PSCI_0_2_AFFINITY_LEVEL_ON : PSCI_0_2_AFFINITY_LEVEL_OFF;
        if (online[i])
            break;
    }
    pthread_mutex_unlock(&cpu_lock);
    return result;
}

static int affinity_info(uint64_t target, uint64_t level) {
    if ((target & ~affinity_bits) || level > 3)
        return PSCI_RET_INVALID_PARAMS;
    int here = local_affinity(target, level);
    if (here == PSCI_0_2_AFFINITY_LEVEL_ON || (!level && here >= 0))
        return here;
    int peer = (int64_t)call((struct frame){AFFINITY, target, level, 0, 0});
    return peer >= 0 ? peer : here;
}

static void handle_psci(struct fabric_vcpu *cpu) {
    uint32_t fn = cpu->run->hypercall.nr;
    if (fn == PSCI_0_2_FN_CPU_OFF) {
        pthread_mutex_lock(&cpu_lock);
        if (fabric_vcpu_poweroff(cpu) < 0)
            die("park vCPU");
        online[cpu->id] = false;
        while (!online[cpu->id])
            pthread_cond_wait(&cpu_ready, &cpu_lock);
        pthread_mutex_unlock(&cpu_lock);
        return;
    }
    uint64_t arg[3];
    if (fabric_vcpu_psci_args(cpu, arg) < 0)
        die("read PSCI arguments");
    int status = PSCI_RET_NOT_SUPPORTED;
    switch (fn) {
    case PSCI_0_2_FN_AFFINITY_INFO:
    case PSCI_0_2_FN64_AFFINITY_INFO:
        status = affinity_info(arg[0], arg[1]);
        break;
    case PSCI_0_2_FN_CPU_ON:
    case PSCI_0_2_FN64_CPU_ON:
        status = PSCI_RET_INVALID_PARAMS;
        for (unsigned i = 0; i < NCPU; i++) {
            if ((mpidrs[i] & affinity_bits) != arg[0])
                continue;
            if (local(i))
                status = start_cpu(i, arg[1], arg[2]);
            else {
                unsigned features = atomic_load(&guest_features);
                if (primary && features != (FABRIC_PV_SGI | FABRIC_PV_TLBI | FABRIC_PV_UART)) {
                    fprintf(stderr,
                            "Cannot start remote vCPU: guest kernel must advertise Fabric v1 SGI, TLBI and "
                            "UART hooks (received %#x)\n",
                            features);
                    _exit(1);
                }
                atomic_store(&has_remote, true);
                status = (int64_t)call((struct frame){START, i, arg[1], arg[2], 0});
            }
            break;
        }
        break;
    }
    if (fabric_vcpu_set_x(cpu, 0, (int64_t)status) < 0)
        die("return PSCI");
}

static uint64_t uart_access(uint64_t addr, unsigned len, bool write_mmio, uint64_t val) {
    if (addr == FABRIC_UART_MASK && write_mmio && len == 4 && val <= 1) {
        board_check(fabric_sgi_uart_enable(&sgi, val != 0), "PL011 mask");
        return 0;
    }
    pthread_mutex_lock(&uart_lock);
    board_check(fabric_uart_mmio(&uart, addr, (uint8_t *)&val, len, write_mmio, STDOUT_FILENO),
                "PL011 register");
    board_check(fabric_sgi_uart_level(&sgi, fabric_uart_irq_level(&uart)), "PL011 IRQ");
    pthread_cond_signal(&uart_space);
    pthread_mutex_unlock(&uart_lock);
    return val;
}

static void *receive(void *unused) {
    (void)unused;
    for (;;) {
        struct frame f;
        transfer(&f, false);
        uint64_t r = 0;
        switch (f.op) {
        case REPLY:
            pthread_mutex_lock(&rx);
            response = f.a;
            replied = true;
            pthread_cond_signal(&got_reply);
            pthread_mutex_unlock(&rx);
            continue;
        case START:
            if (f.a >= NCPU)
                die("invalid PSCI target");
            r = (int64_t)start_cpu(f.a, f.b, f.c);
            break;
        case AFFINITY:
            if (f.b > 3 || (f.a & ~affinity_bits))
                die("invalid PSCI affinity");
            r = (int64_t)local_affinity(f.a, f.b);
            break;
        case SGI: {
            uint64_t remote_targets = f.a;
            if (!remote_targets || (remote_targets & ~(primary ? primary_cpu_mask : peer_cpu_mask)) || f.b >= 16) {
                errno = EPROTO;
                die("invalid SGI");
            }
            while (remote_targets) {
                unsigned cpu = __builtin_ctzll(remote_targets);
                board_check(fabric_sgi_raise(&sgi, cpu, f.b), "receive SGI");
                remote_targets &= remote_targets - 1;
            }
            break;
        }
        case TLBI:
            if (fabric_tlbi_invalidate(&tlbi) < 0)
                die("remote TLBI");
            break;
        case UART:
            if (!primary || f.b > 8 || f.c > 1)
                die("invalid console frame");
            r = uart_access(f.a, f.b, f.c, f.d);
            break;
        case STOP:
            _exit(f.a == 0 ? 0 : 1);
        default:
            errno = EPROTO;
            die("unknown control frame");
        }
        struct frame reply = {.op = REPLY, .a = r};
        transfer(&reply, true);
    }
    return NULL;
}

static int deliver(void *context, unsigned target, unsigned irq) {
    struct frame *remote = context;
    if (local(target))
        return fabric_sgi_raise(&sgi, target, irq);
    remote->a |= UINT64_C(1) << target;
    remote->b = irq;
    return 0;
}

static void mmio(struct fabric_vcpu *cpu) {
    struct kvm_run *run = cpu->run;
    uint64_t addr = run->mmio.phys_addr, val = 0;
    unsigned len = run->mmio.len;
    bool wr = run->mmio.is_write;
    if (!len || len > sizeof(val))
        die("MMIO size");
    if (wr)
        memcpy(&val, run->mmio.data, len);
    if (addr == FABRIC_PV_READY && wr && len == 4 && primary && cpu->id == 0) {
        if (val != (FABRIC_PV_READY_V1 | FABRIC_PV_SGI) && val != (FABRIC_PV_READY_V1 | FABRIC_PV_TLBI) &&
            val != (FABRIC_PV_READY_V1 | FABRIC_PV_UART)) {
            errno = EPROTO;
            die("unknown guest Fabric protocol");
        }
        atomic_fetch_or(&guest_features, (unsigned)val & 0xff);
    } else if (addr == FABRIC_PV_BASE && wr && len == 8) {
        struct frame remote = {.op = SGI};
        board_check(fabric_sgi_send(val, mpidrs, NCPU, deliver, &remote), "route SGI");
        if (remote.a)
            call(remote);
    } else if (addr == FABRIC_SGI_ACK && !wr && len == 4) {
        uint32_t bits;
        board_check(fabric_sgi_read(&sgi, cpu->id, &bits), "drain SGIs");
        val = bits;
    } else if (addr == FABRIC_PV_BASE + FABRIC_TLBI_REQUEST_OFFSET && !wr && len == 4) {
        if (atomic_load(&has_remote))
            call((struct frame){.op = TLBI});
    } else if ((addr >= FABRIC_UART_BASE && addr < FABRIC_UART_BASE + 4096) || addr == FABRIC_UART_MASK) {
        val = primary ? uart_access(addr, len, wr, val) : call((struct frame){UART, addr, len, wr, val});
    } else {
        fprintf(stderr, "unknown MMIO %#lx on CPU %u\n", (unsigned long)addr, cpu->id);
        _exit(1);
    }
    if (!wr)
        memcpy(run->mmio.data, &val, len);
}

static void *run(void *arg) {
    struct fabric_vcpu *cpu = arg;
    pthread_mutex_lock(&cpu_lock);
    while (!online[cpu->id])
        pthread_cond_wait(&cpu_ready, &cpu_lock);
    pthread_mutex_unlock(&cpu_lock);
    for (;;) {
        if (fabric_vcpu_run(cpu) < 0) {
            if (errno == EINTR)
                continue;
            die("KVM_RUN");
        }
        switch (cpu->run->exit_reason) {
        case KVM_EXIT_INTR:
            break;
        case KVM_EXIT_MMIO:
            mmio(cpu);
            break;
        case KVM_EXIT_HYPERCALL:
            handle_psci(cpu);
            break;
        case KVM_EXIT_SYSTEM_EVENT: {
            unsigned code = cpu->run->system_event.type != KVM_SYSTEM_EVENT_SHUTDOWN;
            struct frame f = {.op = STOP, .a = code};
            transfer(&f, true);
            _exit(code);
        }
        default:
            fprintf(stderr, "KVM exit %u on CPU %u\n", cpu->run->exit_reason, cpu->id);
            _exit(1);
        }
    }
    return NULL;
}

static void thread(void *(*fn)(void *), void *arg) {
    pthread_t id;
    int err = pthread_create(&id, NULL, fn, arg);
    if (err) {
        errno = err;
        die("pthread_create");
    }
    pthread_detach(id);
}

int main(int argc, char **argv) {
    if (argc != 6 || (strcmp(argv[1], "primary") && strcmp(argv[1], "peer"))) {
        fprintf(stderr,
                "usage: %s primary|peer PATCHED_IMAGE INITRD|- RAM_MIB BOOTARGS (connected RAM/control "
                "sockets on fd 3/4)\n",
                argv[0]);
        return 2;
    }
    primary = !strcmp(argv[1], "primary");
    char *end;
    unsigned long mib = strtoul(argv[4], &end, 10);
    if (*end || mib < 128 || mib > 1024 * 1024)
        return 2;
    size_t bytes = (size_t)mib << 20;
    ram_end = FABRIC_RAM_BASE + bytes;
    const char *numa_mode = getenv("FABRIC_KVM_NUMA");
    bool use_numa = numa_mode && !strcmp(numa_mode, "1");
    if (use_numa && mib < 256) {
        fprintf(stderr, "NUMA requires at least 256 MiB of guest RAM\n");
        return 2;
    }
    struct fabric_board_numa numa = {.primary_cpus = SPLIT, .primary_bytes = bytes / 2};
    if (fabric_kvm_open(&vm) < 0 || fabric_kvm_forward_psci(&vm) < 0)
        die("KVM/PSCI");
    int gic = fabric_gic_create(vm.vm_fd, NCPU + 1);
    board_check(gic, "VGICv3");
    for (unsigned i = 0; i < NCPU; i++)
        if (fabric_vcpu_open(&vm, &cpus[i], i) < 0 || fabric_vcpu_mpidr(&cpus[i], &mpidrs[i]) < 0)
            die("vCPU topology");
    if (fabric_tlbi_open(&vm, &tlbi, NCPU) < 0)
        die("maintenance vCPU");
    board_check(fabric_gic_init(gic), "initialize VGIC");
    if (!primary)
        board_check(fabric_gic_enable_peer(gic), "enable peer VGIC");
    board_check(fabric_sgi_init(&sgi, vm.vm_fd, NCPU), "SGI controller");
    fabric_uart_init(&uart);
    struct fabric_clock_sample clock;
    if (fabric_clock_sync(vm.vm_fd, CONTROL, primary, &clock) < 0)
        die("ARM counter sync");
    fprintf(stderr, "counter Hz=%lu uncertainty=%lu ticks\n", (unsigned long)clock.frequency_hz,
            (unsigned long)clock.uncertainty_ticks);
    struct fabric_coherence *memory;
    size_t primary_bytes = use_numa ? numa.primary_bytes : bytes;
    if (fabric_coherence_open(&memory, vm.vm_fd, 0, FABRIC_RAM_BASE, bytes, primary_bytes, RAM_LINK, primary) < 0)
        die("coherent RAM");
    struct fabric_board_boot board = {0};
    if (primary)
        board_check(fabric_board_load(fabric_coherence_ram(memory), bytes, argv[2],
                                      !strcmp(argv[3], "-") ? NULL : argv[3], argv[5], mpidrs, NCPU,
                                      NCPU + 1, use_numa ? &numa : NULL, &board),
                    "load native guest");
    struct frame f = {READY, NCPU, mib, primary, CONTROL_VERSION};
    transfer(&f, true);
    transfer(&f, false);
    if (f.op != READY || f.a != NCPU || f.b != mib || f.c != !primary || f.d != CONTROL_VERSION) {
        errno = EPROTO;
        die("peer layout");
    }
    atomic_store(&has_remote, !primary);
    thread(receive, NULL);
    for (unsigned i = 0; i < NCPU; i++)
        if (local(i))
            thread(run, &cpus[i]);
    if (!primary)
        pthread_exit(NULL);
    if (start_cpu(0, board.entry, board.dtb) != PSCI_RET_SUCCESS)
        die("boot entry");
    uint8_t buf[128];
    for (;;) {
        ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
        if (n == 0)
            pthread_exit(NULL);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            die("read console");
        }
        pthread_mutex_lock(&uart_lock);
        for (size_t i = 0; i < (size_t)n;) {
            i += fabric_uart_receive(&uart, buf + i, n - i);
            board_check(fabric_sgi_uart_level(&sgi, fabric_uart_irq_level(&uart)), "console IRQ");
            if (i < (size_t)n)
                pthread_cond_wait(&uart_space, &uart_lock);
        }
        pthread_mutex_unlock(&uart_lock);
    }
}
