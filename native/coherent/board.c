#include "board.h"

#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <libfdt.h>
#include <linux/kvm.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>

#define MiB (UINT64_C(1) << 20)
#define FDT_CAPACITY (64 * 1024)
#define NUMA_ALIGNMENT (64 * 1024)
#define GICR_SIZE_PER_CPU UINT64_C(0x20000)
#define MPIDR_AFFINITY UINT64_C(0xff00ffffff)

static int read_bytes(int fd, void *buffer, size_t bytes) {
    uint8_t *pos = buffer;
    while (bytes) {
        ssize_t n = read(fd, pos, bytes);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return n ? -errno : -ENOEXEC;
        pos += n;
        bytes -= n;
    }
    return 0;
}

static int open_image(const char *path, size_t *size) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -errno;
    struct stat st;
    int err = 0;
    if (fstat(fd, &st)) err = -errno;
    else if (!S_ISREG(st.st_mode) || st.st_size < 1) err = -ENOEXEC;
    if (err) { close(fd); return err; }
    *size = (size_t)st.st_size;
    return fd;
}

static bool valid_cpu_count(unsigned count) {
    return count && count <= (FABRIC_UART_BASE - FABRIC_GICR_BASE) / GICR_SIZE_PER_CPU;
}

static int make_dtb(void *dtb, size_t ram_size, const uint64_t *mpidrs,
                    unsigned cpus, unsigned redistributors, const struct fabric_board_numa *numa,
                    const char *cmdline, uint64_t initrd, size_t initrd_size) {
    char name[64];
    /* Write sequentially: node offsets never become stale when properties are added. */
#define FDT(expr) do { if ((expr) < 0) return -ENOSPC; } while (0)
    FDT(fdt_create(dtb, FDT_CAPACITY));
    FDT(fdt_finish_reservemap(dtb));
    FDT(fdt_begin_node(dtb, ""));
    FDT(fdt_property_string(dtb, "compatible", "fabric,kvm-arm64"));
    FDT(fdt_property_string(dtb, "model", "Fabric ARM64"));
    FDT(fdt_property_u32(dtb, "#address-cells", 2));
    FDT(fdt_property_u32(dtb, "#size-cells", 2));
    FDT(fdt_property_u32(dtb, "interrupt-parent", 1));

    FDT(fdt_begin_node(dtb, "chosen"));
    FDT(fdt_property_string(dtb, "bootargs", cmdline));
    FDT(fdt_property_string(dtb, "stdout-path", "/pl011@9000000"));
    if (initrd_size) {
        FDT(fdt_property_u64(dtb, "linux,initrd-start", initrd));
        FDT(fdt_property_u64(dtb, "linux,initrd-end", initrd + initrd_size));
    }
    FDT(fdt_end_node(dtb));

    unsigned memory_nodes = numa ? 2 : 1;
    uint64_t first_size = numa ? numa->primary_bytes : ram_size;
    uint64_t memory_base = FABRIC_RAM_BASE;
    for (unsigned i = 0; i < memory_nodes; ++i) {
        uint64_t size = i ? ram_size - first_size : first_size;
        snprintf(name, sizeof(name), "memory@%llx", (unsigned long long)memory_base);
        FDT(fdt_begin_node(dtb, name));
        FDT(fdt_property_string(dtb, "device_type", "memory"));
        const fdt64_t reg[] = { cpu_to_fdt64(memory_base), cpu_to_fdt64(size) };
        FDT(fdt_property(dtb, "reg", reg, sizeof(reg)));
        if (numa) FDT(fdt_property_u32(dtb, "numa-node-id", i));
        FDT(fdt_end_node(dtb));
        memory_base += size;
    }
    if (numa) {
        const fdt32_t distance[] = { 0, 0, cpu_to_fdt32(10),
                                      0, cpu_to_fdt32(1), cpu_to_fdt32(40),
                                      cpu_to_fdt32(1), 0, cpu_to_fdt32(40),
                                      cpu_to_fdt32(1), cpu_to_fdt32(1), cpu_to_fdt32(10) };
        FDT(fdt_begin_node(dtb, "distance-map"));
        FDT(fdt_property_string(dtb, "compatible", "numa-distance-map-v1"));
        FDT(fdt_property(dtb, "distance-matrix", distance, sizeof(distance)));
        FDT(fdt_end_node(dtb));
    }

    FDT(fdt_begin_node(dtb, "cpus"));
    FDT(fdt_property_u32(dtb, "#address-cells", 2));
    FDT(fdt_property_u32(dtb, "#size-cells", 0));
    for (unsigned i = 0; i < cpus; ++i) {
        uint64_t id = mpidrs[i] & MPIDR_AFFINITY;
        for (unsigned j = 0; j < i; ++j)
            if (id == (mpidrs[j] & MPIDR_AFFINITY)) return -EINVAL;
        snprintf(name, sizeof(name), "cpu@%llx", (unsigned long long)id);
        FDT(fdt_begin_node(dtb, name));
        FDT(fdt_property_string(dtb, "device_type", "cpu"));
        FDT(fdt_property_string(dtb, "compatible", "arm,arm-v8"));
        FDT(fdt_property_string(dtb, "enable-method", "psci"));
        FDT(fdt_property_u64(dtb, "reg", id));
        if (numa) FDT(fdt_property_u32(dtb, "numa-node-id", i >= numa->primary_cpus));
        FDT(fdt_end_node(dtb));
    }
    FDT(fdt_end_node(dtb));
    FDT(fdt_begin_node(dtb, "psci"));
    FDT(fdt_property_string(dtb, "compatible", "arm,psci-0.2"));
    FDT(fdt_property_string(dtb, "method", "hvc"));
    FDT(fdt_end_node(dtb));

    FDT(fdt_begin_node(dtb, "interrupt-controller@8000000"));
    FDT(fdt_property_string(dtb, "compatible", "arm,gic-v3"));
    FDT(fdt_property(dtb, "interrupt-controller", NULL, 0));
    FDT(fdt_property_u32(dtb, "#interrupt-cells", 3));
    FDT(fdt_property_u32(dtb, "phandle", 1));
    FDT(fdt_property_u64(dtb, "fabric,sgi-doorbell", FABRIC_PV_BASE));
    FDT(fdt_property_u32(dtb, "fabric,uart-intid", FABRIC_UART_IRQ));
    const fdt64_t gic[] = { cpu_to_fdt64(FABRIC_GICD_BASE), cpu_to_fdt64(0x10000),
                            cpu_to_fdt64(FABRIC_GICR_BASE), cpu_to_fdt64(GICR_SIZE_PER_CPU * redistributors) };
    FDT(fdt_property(dtb, "reg", gic, sizeof(gic)));
    FDT(fdt_end_node(dtb));

    FDT(fdt_begin_node(dtb, "timer"));
    FDT(fdt_property_string(dtb, "compatible", "arm,armv8-timer"));
    const fdt32_t timer[] = {
        cpu_to_fdt32(1), cpu_to_fdt32(13), cpu_to_fdt32(4),
        cpu_to_fdt32(1), cpu_to_fdt32(14), cpu_to_fdt32(4),
        cpu_to_fdt32(1), cpu_to_fdt32(11), cpu_to_fdt32(4),
        cpu_to_fdt32(1), cpu_to_fdt32(10), cpu_to_fdt32(4)
    };
    FDT(fdt_property(dtb, "interrupts", timer, sizeof(timer)));
    FDT(fdt_property(dtb, "always-on", NULL, 0));
    FDT(fdt_end_node(dtb));

    FDT(fdt_begin_node(dtb, "apb-clock"));
    FDT(fdt_property_string(dtb, "compatible", "fixed-clock"));
    FDT(fdt_property_u32(dtb, "#clock-cells", 0));
    FDT(fdt_property_u32(dtb, "clock-frequency", 24000000));
    FDT(fdt_property_u32(dtb, "phandle", 2));
    FDT(fdt_end_node(dtb));

    FDT(fdt_begin_node(dtb, "pl011@9000000"));
    const char pl011[] = "arm,pl011\0arm,primecell";
    FDT(fdt_property(dtb, "compatible", pl011, sizeof(pl011)));
    const fdt64_t uart[] = { cpu_to_fdt64(FABRIC_UART_BASE), cpu_to_fdt64(0x1000) };
    FDT(fdt_property(dtb, "reg", uart, sizeof(uart)));
    const fdt32_t irq[] = { 0, cpu_to_fdt32(FABRIC_UART_IRQ - 32), cpu_to_fdt32(4) };
    FDT(fdt_property(dtb, "interrupts", irq, sizeof(irq)));
    const fdt32_t clocks[] = { cpu_to_fdt32(2), cpu_to_fdt32(2) };
    FDT(fdt_property(dtb, "clocks", clocks, sizeof(clocks)));
    const char clock_names[] = "uartclk\0apb_pclk";
    FDT(fdt_property(dtb, "clock-names", clock_names, sizeof(clock_names)));
    FDT(fdt_end_node(dtb));
    FDT(fdt_end_node(dtb));
    FDT(fdt_finish(dtb));
#undef FDT
    return 0;
}

static uint64_t read_le64(const unsigned char *buf) {
    uint64_t v;
    memcpy(&v, buf, sizeof(v));
    return le64toh(v);
}

int fabric_board_load(void *ram, size_t ram_size, const char *kernel,
                      const char *initrd, const char *bootargs,
                      const uint64_t *mpidrs, unsigned ncpus, unsigned redistributors,
                      const struct fabric_board_numa *numa,
                      struct fabric_board_boot *out) {
    if (!ram || !kernel || !mpidrs || !out || (!ncpus || ncpus > redistributors || !valid_cpu_count(redistributors)) ||
        ram_size > UINT64_MAX - FABRIC_RAM_BASE) return -EINVAL;
    if (numa && (!numa->primary_cpus || numa->primary_cpus >= ncpus ||
                 !numa->primary_bytes || numa->primary_bytes >= ram_size ||
                 numa->primary_bytes % NUMA_ALIGNMENT || ram_size % NUMA_ALIGNMENT)) return -EINVAL;
    /* The primary stages the boot artifacts before any guest CPU can demand pages from its peer. */
    size_t boot_ram = numa ? numa->primary_bytes : ram_size;
    uint8_t hdr[64];
    size_t file_size, initrd_size = 0;
    int fd = open_image(kernel, &file_size);
    if (fd < 0) return fd;
    int err = read_bytes(fd, hdr, sizeof(hdr));
    if (!err && (memcmp(hdr + 56, "ARM\x64", 4) || (read_le64(hdr + 24) & 1))) err = -ENOEXEC;
    if (err) { close(fd); return err; }

    uint64_t offset = read_le64(hdr + 8), image_size = read_le64(hdr + 16);
    if (!image_size) { close(fd); return -ENOEXEC; }
    uint64_t span = image_size > file_size ? image_size : file_size;
    if (offset > boot_ram || span > boot_ram - offset) { close(fd); return -ENOSPC; }
    memcpy((uint8_t *)ram + offset, hdr, sizeof(hdr));
    err = read_bytes(fd, (uint8_t *)ram + offset + sizeof(hdr), file_size - sizeof(hdr));
    close(fd);
    if (err) return err;

    uint64_t dt = (offset + span + 7) & ~UINT64_C(7);
    if (dt > boot_ram || FDT_CAPACITY > boot_ram - dt) return -ENOSPC;
    uint64_t rd = (dt + FDT_CAPACITY + 2 * MiB - 1) & ~(2 * MiB - 1);
    if (initrd) {
        fd = open_image(initrd, &initrd_size);
        if (fd < 0) return fd;
        if (rd > boot_ram || initrd_size > boot_ram - rd ||
            rd + initrd_size > 32 * 1024 * MiB) err = -ENOSPC;
        else err = read_bytes(fd, (uint8_t *)ram + rd, initrd_size);
        close(fd);
        if (err) return err;
    }
    err = make_dtb((uint8_t *)ram + dt, ram_size, mpidrs, ncpus, redistributors, numa,
                   bootargs ? bootargs : "console=ttyAMA0", FABRIC_RAM_BASE + rd, initrd_size);
    if (err) return err;
    out->entry = FABRIC_RAM_BASE + offset;
    out->dtb = FABRIC_RAM_BASE + dt;
    return 0;
}

static int gic_attr(int fd, uint32_t group, uint64_t attribute, void *value) {
    struct kvm_device_attr attr = { .group = group, .attr = attribute, .addr = (uintptr_t)value };
    return ioctl(fd, KVM_SET_DEVICE_ATTR, &attr) < 0 ? -errno : 0;
}

int fabric_gic_create(int vm_fd, unsigned ncpus) {
    if (!valid_cpu_count(ncpus)) return -EINVAL;
    struct kvm_create_device dev = { .type = KVM_DEV_TYPE_ARM_VGIC_V3 };
    if (ioctl(vm_fd, KVM_CREATE_DEVICE, &dev) < 0) return -errno;
    uint64_t dist = FABRIC_GICD_BASE, redist = FABRIC_GICR_BASE;
    uint32_t irqs = 64;
    int err = gic_attr(dev.fd, KVM_DEV_ARM_VGIC_GRP_ADDR, KVM_VGIC_V3_ADDR_TYPE_DIST, &dist);
    if (!err) err = gic_attr(dev.fd, KVM_DEV_ARM_VGIC_GRP_ADDR, KVM_VGIC_V3_ADDR_TYPE_REDIST, &redist);
    if (!err) err = gic_attr(dev.fd, KVM_DEV_ARM_VGIC_GRP_NR_IRQS, 0, &irqs);
    if (err) { close(dev.fd); return err; }
    return (int)dev.fd;
}

int fabric_gic_init(int gic_fd) {
    return gic_attr(gic_fd, KVM_DEV_ARM_VGIC_GRP_CTRL, KVM_DEV_ARM_VGIC_CTRL_INIT, NULL);
}

int fabric_gic_enable_peer(int gic_fd) {
    /* Linux configures the boot provider's distributor; other providers only run its APs. */
    uint32_t ctlr = 0x12; /* GICD_CTLR.ARE_NS | EnableGrp1NS */
    return gic_attr(gic_fd, KVM_DEV_ARM_VGIC_GRP_DIST_REGS, 0, &ctlr);
}

int fabric_sgi_init(struct fabric_sgi_controller *ctl, int vm_fd, unsigned count) {
    if (!ctl || !valid_cpu_count(count)) return -EINVAL;
    *ctl = (struct fabric_sgi_controller){0};
    ctl->pending = calloc(count, sizeof(*ctl->pending));
    if (!ctl->pending) return -ENOMEM;
    ctl->count = count;
    ctl->vm_fd = vm_fd;
    int err = pthread_mutex_init(&ctl->mutex, NULL);
    if (err) { free(ctl->pending); return -err; }
    return 0;
}

void fabric_sgi_destroy(struct fabric_sgi_controller *ctl) {
    pthread_mutex_destroy(&ctl->mutex);
    free(ctl->pending);
}

int fabric_sgi_send(uint64_t value, const uint64_t *mpidrs, unsigned count,
                    int (*deliver)(void *, unsigned, unsigned), void *opaque) {
    if (!mpidrs || !deliver || !valid_cpu_count(count)) return -EINVAL;
    /* Linux issues targeted ICC_SGI1R_EL1 writes. IRM and reserved bits are rejected. */
    const uint64_t allowed = UINT64_C(0x00fff0ff0fffffff);
    if (value & ~allowed) return -EINVAL;
    unsigned sgi = (value >> 24) & 15;
    uint64_t aff = ((value >> 16) & 0xff) << 8 | ((value >> 32) & 0xff) << 16 |
                   ((value >> 48) & 0xff) << 32 | ((value >> 44) & 15) << 4;
    for (unsigned i = 0; i < count; ++i) {
        uint64_t mpidr = mpidrs[i] & MPIDR_AFFINITY;
        if ((mpidr & ~UINT64_C(15)) != aff || !(value & (1u << (mpidr & 15)))) continue;
        int err = deliver(opaque, i, sgi);
        if (err) return err;
    }
    return 0;
}

static int set_sgi_ppi(struct fabric_sgi_controller *ctl, unsigned cpu, bool level) {
    struct kvm_irq_level line = {
        .irq = (KVM_ARM_IRQ_TYPE_PPI << KVM_ARM_IRQ_TYPE_SHIFT) |
               (cpu << KVM_ARM_IRQ_VCPU_SHIFT) | FABRIC_SGI_PPI, .level = level
    };
    return ioctl(ctl->vm_fd, KVM_IRQ_LINE, &line) < 0 ? -errno : 0;
}

static bool uart_asserted(struct fabric_sgi_controller *ctl, unsigned cpu) {
    return cpu == 0 && ctl->uart_pv && ctl->uart_enabled && ctl->uart_level;
}

int fabric_sgi_raise(struct fabric_sgi_controller *ctl, unsigned cpu, unsigned sgi) {
    if (cpu >= ctl->count || sgi >= 16) return -EINVAL;
    pthread_mutex_lock(&ctl->mutex);
    int err = ctl->pending[cpu] || uart_asserted(ctl, cpu) ? 0 : set_sgi_ppi(ctl, cpu, true);
    if (!err) ctl->pending[cpu] |= (uint16_t)(1u << sgi);
    pthread_mutex_unlock(&ctl->mutex);
    return err;
}

int fabric_sgi_read(struct fabric_sgi_controller *ctl, unsigned cpu, uint32_t *bits) {
    if (cpu >= ctl->count || !bits) return -EINVAL;
    pthread_mutex_lock(&ctl->mutex);
    *bits = ctl->pending[cpu];
    bool serial = uart_asserted(ctl, cpu);
    int err = *bits && !serial ? set_sgi_ppi(ctl, cpu, false) : 0;
    if (serial) *bits |= FABRIC_UART_PENDING;
    if (!err) ctl->pending[cpu] = 0;
    pthread_mutex_unlock(&ctl->mutex);
    return err;
}

static int set_uart_spi(int vm_fd, bool level) {
    struct kvm_irq_level line = {
        .irq = (KVM_ARM_IRQ_TYPE_SPI << KVM_ARM_IRQ_TYPE_SHIFT) | FABRIC_UART_IRQ, .level = level
    };
    return ioctl(vm_fd, KVM_IRQ_LINE, &line) < 0 ? -errno : 0;
}

static int update_uart_ppi(struct fabric_sgi_controller *ctl, bool old_level) {
    bool level = uart_asserted(ctl, 0);
    return !ctl->pending[0] && level != old_level ? set_sgi_ppi(ctl, 0, level) : 0;
}

int fabric_sgi_uart_level(struct fabric_sgi_controller *ctl, bool level) {
    pthread_mutex_lock(&ctl->mutex);
    int err = 0;
    if (level != ctl->uart_level) {
        bool old_level = uart_asserted(ctl, 0);
        ctl->uart_level = level;
        err = ctl->uart_pv ? update_uart_ppi(ctl, old_level) : set_uart_spi(ctl->vm_fd, level);
    }
    pthread_mutex_unlock(&ctl->mutex);
    return err;
}

int fabric_sgi_uart_enable(struct fabric_sgi_controller *ctl, bool enable) {
    pthread_mutex_lock(&ctl->mutex);
    bool old_level = uart_asserted(ctl, 0);
    int err = !ctl->uart_pv && ctl->uart_level ? set_uart_spi(ctl->vm_fd, false) : 0;
    ctl->uart_pv = true;
    ctl->uart_enabled = enable;
    if (!err) err = update_uart_ppi(ctl, old_level);
    pthread_mutex_unlock(&ctl->mutex);
    return err;
}

enum { DR = 0x00, FR = 0x18, IBRD = 0x24, FBRD = 0x28, LCRH = 0x2c,
       CR = 0x30, IFLS = 0x34, IMSC = 0x38, RIS = 0x3c, MIS = 0x40, ICR = 0x44, DMACR = 0x48 };
enum { RXIRQ = 1 << 4, TXIRQ = 1 << 5 };

void fabric_uart_init(struct fabric_uart *uart) {
    memset(uart, 0, sizeof(*uart));
    uart->registers[CR / 4] = 0x300;
    uart->registers[IFLS / 4] = 0x12;
}

size_t fabric_uart_receive(struct fabric_uart *uart, const uint8_t *data, size_t size) {
    size_t n = 0;
    while (n < size && uart->rx_count < sizeof(uart->rx)) {
        uart->rx[(uart->rx_head + uart->rx_count) % sizeof(uart->rx)] = data[n++];
        ++uart->rx_count;
    }
    return n;
}

static uint32_t uart_raw(const struct fabric_uart *uart) {
    return uart->registers[RIS / 4] | (uart->rx_count ? RXIRQ : 0);
}

bool fabric_uart_irq_level(const struct fabric_uart *uart) {
    return (uart_raw(uart) & uart->registers[IMSC / 4]) != 0;
}

int fabric_uart_mmio(struct fabric_uart *uart, uint64_t addr, uint8_t *data,
                     unsigned size, bool write_access, int console_fd) {
    if (addr < FABRIC_UART_BASE || addr >= FABRIC_UART_BASE + 0x1000) return -ENXIO;
    if ((size != 1 && size != 2 && size != 4) || ((addr - FABRIC_UART_BASE) & 3)) return -EINVAL;
    unsigned reg = addr - FABRIC_UART_BASE;
    uint32_t value = 0;
    if (write_access) {
        for (unsigned i = 0; i < size; ++i) value |= (uint32_t)data[i] << (8 * i);
        if (reg == DR) {
            uint8_t ch = (uint8_t)value;
            ssize_t n;
            do { n = write(console_fd, &ch, 1); } while (n < 0 && errno == EINTR);
            if (n != 1) return n < 0 ? -errno : -EIO;
            uart->registers[RIS / 4] |= TXIRQ;
        } else if (reg == ICR) {
            uart->registers[RIS / 4] &= ~value;
        } else if (reg >= IBRD && reg <= IMSC) {
            uart->registers[reg / 4] = value;
        }
        return 0;
    }
    static const uint8_t id[] = { 0x11, 0x10, 0x14, 0, 0x0d, 0xf0, 0x05, 0xb1 };
    if (reg >= 0xfe0) value = id[(reg - 0xfe0) / 4];
    else if (reg == DR && uart->rx_count) {
        value = uart->rx[uart->rx_head];
        uart->rx_head = (uart->rx_head + 1) % sizeof(uart->rx);
        --uart->rx_count;
    } else if (reg == FR) {
        value = 0x80 | (uart->rx_count == 0 ? 0x10 : 0) |
                (uart->rx_count == sizeof(uart->rx) ? 0x40 : 0);
    } else if (reg == RIS) value = uart_raw(uart);
    else if (reg == MIS) value = uart_raw(uart) & uart->registers[IMSC / 4];
    else if (reg <= DMACR) value = uart->registers[reg / 4];
    for (unsigned i = 0; i < size; ++i) data[i] = (uint8_t)(value >> (8 * i));
    return 0;
}
