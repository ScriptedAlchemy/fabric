#define _GNU_SOURCE
#include "board.h"

#include <assert.h>
#include <endian.h>
#include <errno.h>
#include <libfdt.h>
#include <stdarg.h>
#include <linux/kvm.h>
#include <sys/ioctl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

static struct kvm_irq_level last_line;
static unsigned events;

int __wrap_ioctl(int fd, unsigned long request, ...) {
    assert(fd == 123 && request == KVM_IRQ_LINE);
    va_list args;
    va_start(args, request);
    last_line = *va_arg(args, struct kvm_irq_level *);
    va_end(args);
    ++events;
    return 0;
}

static void test_console_irq(void) {
    struct fabric_sgi_controller sgi;
    assert(fabric_sgi_init(&sgi, 123, 40) == 0);
    uint32_t bits;
    unsigned ppi = (KVM_ARM_IRQ_TYPE_PPI << KVM_ARM_IRQ_TYPE_SHIFT) | FABRIC_SGI_PPI;
    unsigned spi = (KVM_ARM_IRQ_TYPE_SPI << KVM_ARM_IRQ_TYPE_SHIFT) | FABRIC_UART_IRQ;
    assert(fabric_sgi_uart_level(&sgi, true) == 0 && last_line.irq == spi && last_line.level);
    assert(fabric_sgi_uart_enable(&sgi, false) == 0 && last_line.irq == spi && !last_line.level);
    assert(fabric_sgi_uart_enable(&sgi, true) == 0 && last_line.irq == ppi && last_line.level);
    unsigned previous = events;
    assert(fabric_sgi_raise(&sgi, 0, 3) == 0);
    assert(fabric_sgi_read(&sgi, 0, &bits) == 0 && bits == (FABRIC_UART_PENDING | 8));
    assert(fabric_sgi_read(&sgi, 0, &bits) == 0 && bits == FABRIC_UART_PENDING);
    assert(events == previous);
    assert(fabric_sgi_raise(&sgi, 0, 4) == 0);
    assert(fabric_sgi_uart_level(&sgi, false) == 0 && events == previous);
    assert(fabric_sgi_read(&sgi, 0, &bits) == 0 && bits == 16 && !last_line.level);
    assert(fabric_sgi_uart_enable(&sgi, false) == 0);
    assert(fabric_sgi_uart_level(&sgi, true) == 0 && !last_line.level);
    assert(fabric_sgi_uart_enable(&sgi, true) == 0 && last_line.level);
    assert(fabric_sgi_read(&sgi, 20, &bits) == 0 && !bits);
    fabric_sgi_destroy(&sgi);
}

static int receive_sgi(void *opaque, unsigned cpu, unsigned irq) {
    uint64_t *mask = opaque;
    assert(irq == 2);
    *mask |= UINT64_C(1) << cpu;
    return 0;
}

static void check_memory(const void *dt, int node, uint64_t start, size_t size, int expected_nid) {
    int len;
    assert(node >= 0);
    const fdt64_t *reg = fdt_getprop(dt, node, "reg", &len);
    assert(reg && len == 16 && fdt64_ld(&reg[0]) == start && fdt64_ld(&reg[1]) == size);
    const fdt32_t *nid = fdt_getprop(dt, node, "numa-node-id", &len);
    if (expected_nid >= 0) assert(nid && len == 4 && fdt32_ld(nid) == (unsigned)expected_nid);
    else assert(!nid && len == -FDT_ERR_NOTFOUND);
}

int main(void) {
    test_console_irq();
    enum { visible = 40, redistributors = 41, ram_size = 4 * 1024 * 1024 };
    uint64_t mpidrs[visible];
    for (unsigned i = 0; i < visible; ++i) mpidrs[i] = ((i / 16) << 8) | (i % 16);
    int fd = memfd_create("arm64-image", 0);
    assert(fd >= 0);
    uint8_t header[64] = {0};
    uint64_t span = htole64(sizeof(header));
    memcpy(header + 16, &span, sizeof(span));
    memcpy(header + 56, "ARM\x64", 4);
    assert(write(fd, header, sizeof(header)) == sizeof(header));
    char name[32];
    snprintf(name, sizeof(name), "/proc/self/fd/%d", fd);
    uint8_t *ram = calloc(1, ram_size);
    assert(ram);
    struct fabric_board_boot boot;
    assert(fabric_board_load(ram, ram_size, name, NULL, NULL, mpidrs, visible, visible - 1, NULL, &boot) == -EINVAL);
    assert(fabric_board_load(ram, ram_size, name, NULL, NULL, mpidrs, visible, redistributors, NULL, &boot) == 0);
    const void *dt = ram + (boot.dtb - FABRIC_RAM_BASE);
    assert(fdt_check_header(dt) == 0);
    check_memory(dt, fdt_path_offset(dt, "/memory@40000000"), FABRIC_RAM_BASE, ram_size, -1);
    assert(fdt_path_offset(dt, "/distance-map") == -FDT_ERR_NOTFOUND);
    assert(!fdt_getprop(dt, fdt_path_offset(dt, "/cpus/cpu@0"), "numa-node-id", NULL));

    const struct fabric_board_numa numa = { .primary_cpus = 20, .primary_bytes = ram_size / 2 };
    const struct fabric_board_numa unaligned = { .primary_cpus = 20, .primary_bytes = ram_size / 2 + 1 };
    assert(fabric_board_load(ram, ram_size, name, NULL, NULL, mpidrs, visible, redistributors, &unaligned, &boot) == -EINVAL);
    assert(fabric_board_load(ram, ram_size, name, name, NULL, mpidrs, visible, redistributors, &numa, &boot) == -ENOSPC);
    memset(ram + numa.primary_bytes, 0xff, ram_size - numa.primary_bytes);
    assert(fabric_board_load(ram, ram_size, name, NULL, NULL, mpidrs, visible, redistributors, &numa, &boot) == 0);
    for (size_t i = numa.primary_bytes; i < ram_size; ++i) assert(ram[i] == 0xff);
    dt = ram + (boot.dtb - FABRIC_RAM_BASE);
    assert(fdt_check_header(dt) == 0);
    check_memory(dt, fdt_path_offset(dt, "/memory@40000000"), FABRIC_RAM_BASE, numa.primary_bytes, 0);
    check_memory(dt, fdt_path_offset(dt, "/memory@40200000"),
                 FABRIC_RAM_BASE + numa.primary_bytes, ram_size - numa.primary_bytes, 1);
    int len;
    int map = fdt_node_offset_by_compatible(dt, -1, "numa-distance-map-v1");
    const fdt32_t *distance = fdt_getprop(dt, map, "distance-matrix", &len);
    const uint32_t expected_distance[] = {0, 0, 10, 0, 1, 40, 1, 0, 40, 1, 1, 10};
    assert(distance && len == sizeof(expected_distance));
    for (unsigned i = 0; i < sizeof(expected_distance) / sizeof(expected_distance[0]); ++i)
        assert(fdt32_ld(distance + i) == expected_distance[i]);
    int node = fdt_path_offset(dt, "/cpus");
    int child;
    unsigned count = 0;
    fdt_for_each_subnode(child, dt, node) {
        const fdt32_t *nid = fdt_getprop(dt, child, "numa-node-id", &len);
        assert(nid && len == 4 && fdt32_ld(nid) == (count >= numa.primary_cpus));
        ++count;
    }
    assert(count == visible);
    node = fdt_path_offset(dt, "/interrupt-controller@8000000");
    const fdt64_t *reg = fdt_getprop(dt, node, "reg", &len);
    assert(reg && len == 32 && fdt64_ld(&reg[2]) == FABRIC_GICR_BASE);
    assert(fdt64_ld(&reg[3]) == redistributors * UINT64_C(0x20000));
    const fdt64_t *doorbell = fdt_getprop(dt, node, "fabric,sgi-doorbell", &len);
    assert(doorbell && len == 8 && fdt64_ld(doorbell) == FABRIC_PV_BASE);

    uint64_t mask = 0;
    /* Aff1=1 spans both providers. Target vCPUs 19 and 20 with one SGI. */
    uint64_t message = (UINT64_C(2) << 24) | (UINT64_C(1) << 16) | (1 << 3) | (1 << 4);
    assert(fabric_sgi_send(message, mpidrs, visible, receive_sgi, &mask) == 0);
    assert(mask == ((UINT64_C(1) << 19) | (UINT64_C(1) << 20)));
    assert(fabric_sgi_send(message | (UINT64_C(1) << 40), mpidrs, visible, receive_sgi, &mask) == -EINVAL);
    close(fd);
    free(ram);
    return 0;
}
