#define _GNU_SOURCE
#include "board.h"
#include "vcpu.h"

#include <endian.h>
#include <errno.h>
#include <stdatomic.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

static struct fabric_kvm vm;
static struct fabric_uart uart;
static struct fabric_sgi_controller sgi;
static uint64_t *mpidrs;
static atomic_ulong sgi_writes, sgi_reads;
static pthread_mutex_t uart_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t uart_space = PTHREAD_COND_INITIALIZER;
static bool console_irq;

static void fail(const char *name) {
    perror(name);
    exit(EXIT_FAILURE);
}

static void check(int result, const char *name) {
    if (result < 0) {
        errno = -result;
        fail(name);
    }
}

static void update_uart_irq(void) {
    bool level = fabric_uart_irq_level(&uart);
    if (console_irq == level) return;
    check(fabric_sgi_uart_level(&sgi, level), "KVM_IRQ_LINE");
    console_irq = level;
}

static int deliver_sgi(void *opaque, unsigned target, unsigned irq) {
    return fabric_sgi_raise(opaque, target, irq);
}

static bool pv_mmio(struct fabric_vcpu *cpu) {
    const struct kvm_run *run = cpu->run;
    if (run->mmio.phys_addr == FABRIC_PV_BASE && run->mmio.len == 8 && run->mmio.is_write) {
        uint64_t value;
        memcpy(&value, run->mmio.data, sizeof(value));
        check(fabric_sgi_send(le64toh(value), mpidrs, sgi.count, deliver_sgi, &sgi), "route SGI");
        atomic_fetch_add_explicit(&sgi_writes, 1, memory_order_relaxed);
        return true;
    }
    if (run->mmio.phys_addr == FABRIC_SGI_ACK && run->mmio.len == 4 && !run->mmio.is_write) {
        uint32_t value;
        check(fabric_sgi_read(&sgi, cpu->id, &value), "acknowledge SGI");
        value = htole32(value);
        memcpy(cpu->run->mmio.data, &value, sizeof(value));
        atomic_fetch_add_explicit(&sgi_reads, 1, memory_order_relaxed);
        return true;
    }
    if (run->mmio.phys_addr == FABRIC_UART_MASK && run->mmio.len == 4 && run->mmio.is_write) {
        uint32_t enabled;
        memcpy(&enabled, run->mmio.data, sizeof(enabled));
        check(fabric_sgi_uart_enable(&sgi, le32toh(enabled) != 0), "PL011 mask");
        return true;
    }
    if (run->mmio.phys_addr == FABRIC_PV_READY && run->mmio.len == 4 && run->mmio.is_write) {
        uint32_t value;
        memcpy(&value, run->mmio.data, sizeof(value));
        value = le32toh(value);
        return value == (FABRIC_PV_READY_V1 | FABRIC_PV_SGI) || value == (FABRIC_PV_READY_V1 | FABRIC_PV_TLBI) || value == (FABRIC_PV_READY_V1 | FABRIC_PV_UART);
    }
    /* Native TLBI on this single provider covers every vCPU in the test. */
    if (run->mmio.phys_addr == FABRIC_PV_BASE + 0x10 && run->mmio.len == 4 && !run->mmio.is_write) {
        memset(cpu->run->mmio.data, 0, sizeof(uint32_t));
        return true;
    }
    return false;
}

static void *run(void *arg) {
    struct fabric_vcpu *cpu = arg;
    for (;;) {
        if (fabric_vcpu_run(cpu) < 0) {
            if (errno == EINTR) continue;
            fail("KVM_RUN");
        }
        switch (cpu->run->exit_reason) {
        case KVM_EXIT_MMIO: {
            if (pv_mmio(cpu)) break;
            pthread_mutex_lock(&uart_mutex);
            check(fabric_uart_mmio(&uart, cpu->run->mmio.phys_addr, cpu->run->mmio.data,
                                   cpu->run->mmio.len, cpu->run->mmio.is_write, STDOUT_FILENO),
                  "guest MMIO");
            update_uart_irq();
            pthread_cond_signal(&uart_space);
            pthread_mutex_unlock(&uart_mutex);
            break;
        }
        case KVM_EXIT_INTR: break;
        case KVM_EXIT_SYSTEM_EVENT:
            if (cpu->run->system_event.type == KVM_SYSTEM_EVENT_SHUTDOWN) {
                fprintf(stderr, "fabric_sgi writes=%lu acknowledgements=%lu\n",
                        atomic_load(&sgi_writes), atomic_load(&sgi_reads));
                exit(EXIT_SUCCESS);
            }
            fprintf(stderr, "guest system event %u\n", cpu->run->system_event.type);
            exit(EXIT_FAILURE);
        default:
            fprintf(stderr, "unhandled KVM exit %u on vCPU %u\n", cpu->run->exit_reason, cpu->id);
            exit(EXIT_FAILURE);
        }
    }
}

static unsigned number(const char *arg, unsigned max) {
    char *end;
    errno = 0;
    unsigned long n = strtoul(arg, &end, 10);
    if (errno || !*arg || *end || n == 0 || n > max) {
        fprintf(stderr, "invalid count: %s\n", arg);
        exit(EXIT_FAILURE);
    }
    return n;
}

int main(int argc, char **argv) {
    if (argc != 6) {
        fprintf(stderr, "usage: %s IMAGE INITRD|- CPUS RAM_MIB BOOTARGS\n", argv[0]);
        return EXIT_FAILURE;
    }
    unsigned n = number(argv[3], 120);
    size_t mem_size = (size_t)number(argv[4], 1024 * 1024) << 20;
    void *ram = mmap(NULL, mem_size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (ram == MAP_FAILED) fail("mmap guest RAM");
    if (fabric_kvm_open(&vm) < 0 || fabric_kvm_map(&vm, 0, FABRIC_RAM_BASE, ram, mem_size) < 0)
        fail("KVM guest RAM");
    int gic = fabric_gic_create(vm.vm_fd, n);
    check(gic, "create VGICv3");
    struct fabric_vcpu *cpus = calloc(n, sizeof(*cpus));
    mpidrs = calloc(n, sizeof(*mpidrs));
    if (!cpus || !mpidrs) fail("calloc");
    for (unsigned i = 0; i < n; ++i) {
        if (fabric_vcpu_open(&vm, &cpus[i], i) < 0 || fabric_vcpu_mpidr(&cpus[i], &mpidrs[i]) < 0)
            fail("initialize vCPU");
    }
    check(fabric_gic_init(gic), "initialize VGICv3");
    check(fabric_sgi_init(&sgi, vm.vm_fd, n), "initialize SGI queues");
    struct fabric_board_boot boot;
    check(fabric_board_load(ram, mem_size, argv[1], !strcmp(argv[2], "-") ? NULL : argv[2],
                            argv[5], mpidrs, n, n, NULL, &boot), "load ARM64 Linux");
    if (fabric_vcpu_boot(&cpus[0], boot.entry, boot.dtb) < 0) fail("start boot vCPU");
    fabric_uart_init(&uart);
    for (unsigned i = 0; i < n; ++i) {
        pthread_t thread;
        int err = pthread_create(&thread, NULL, run, &cpus[i]);
        if (err) { errno = err; fail("pthread_create"); }
        pthread_detach(thread);
    }
    uint8_t buf[256];
    for (;;) {
        ssize_t count = read(STDIN_FILENO, buf, sizeof(buf));
        if (count == 0) break;
        if (count < 0) {
            if (errno == EINTR) continue;
            fail("console input");
        }
        size_t offset = 0;
        pthread_mutex_lock(&uart_mutex);
        while (offset < (size_t)count) {
            offset += fabric_uart_receive(&uart, buf + offset, (size_t)count - offset);
            update_uart_irq();
            if (offset < (size_t)count) pthread_cond_wait(&uart_space, &uart_mutex);
        }
        pthread_mutex_unlock(&uart_mutex);
    }
    pthread_exit(NULL);
}
