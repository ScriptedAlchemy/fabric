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

int main(void) {
    test_console_irq();
    enum { visible = 40, redistributors = 41, ram_size = 2 * 1024 * 1024 };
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
    assert(fabric_board_load(ram, ram_size, name, NULL, NULL, mpidrs, visible, visible - 1, &boot) == -EINVAL);
    assert(fabric_board_load(ram, ram_size, name, NULL, NULL, mpidrs, visible, redistributors, &boot) == 0);
    const void *dt = ram + (boot.dtb - FABRIC_RAM_BASE);
    assert(fdt_check_header(dt) == 0);
    int node = fdt_path_offset(dt, "/cpus");
    int child;
    unsigned count = 0;
    fdt_for_each_subnode(child, dt, node) ++count;
    assert(count == visible);
    node = fdt_path_offset(dt, "/interrupt-controller@8000000");
    int len;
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
