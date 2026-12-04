#ifndef FABRIC_ARM64_BOARD_H
#define FABRIC_ARM64_BOARD_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <pthread.h>

#define FABRIC_RAM_BASE UINT64_C(0x40000000)
#define FABRIC_GICD_BASE UINT64_C(0x08000000)
#define FABRIC_GICR_BASE UINT64_C(0x080a0000)
#define FABRIC_UART_BASE UINT64_C(0x09000000)
#define FABRIC_UART_IRQ 33
#define FABRIC_PV_BASE UINT64_C(0x09010000)
#define FABRIC_SGI_ACK (FABRIC_PV_BASE + 8)
#define FABRIC_SGI_PPI 20
#define FABRIC_PV_READY (FABRIC_PV_BASE + 0x18)
#define FABRIC_PV_READY_V1 UINT32_C(0x46420100)
#define FABRIC_PV_SGI 1U
#define FABRIC_PV_TLBI 2U
#define FABRIC_PV_UART 4U
#define FABRIC_UART_MASK (FABRIC_PV_BASE + 0x20)
#define FABRIC_UART_PENDING (1u << 16)

struct fabric_board_boot {
    uint64_t entry;
    uint64_t dtb;
};

struct fabric_board_numa {
    unsigned primary_cpus;
    size_t primary_bytes;
};

int fabric_board_load(void *ram, size_t ram_size, const char *kernel,
                      const char *initrd, const char *bootargs,
                      const uint64_t *mpidrs, unsigned ncpus, unsigned redistributors,
                      const struct fabric_board_numa *numa,
                      struct fabric_board_boot *out);
int fabric_gic_create(int vm_fd, unsigned ncpus);
int fabric_gic_init(int gic_fd);
int fabric_gic_enable_peer(int gic_fd);

struct fabric_sgi_controller {
    int vm_fd;
    unsigned count;
    uint16_t *pending;
    bool uart_pv, uart_enabled, uart_level;
    pthread_mutex_t mutex;
};

int fabric_sgi_init(struct fabric_sgi_controller *ctl, int vm_fd, unsigned count);
void fabric_sgi_destroy(struct fabric_sgi_controller *ctl);
int fabric_sgi_send(uint64_t value, const uint64_t *mpidrs, unsigned count,
                    int (*deliver)(void *, unsigned cpu, unsigned sgi), void *opaque);
int fabric_sgi_raise(struct fabric_sgi_controller *ctl, unsigned cpu, unsigned sgi);
int fabric_sgi_read(struct fabric_sgi_controller *ctl, unsigned cpu, uint32_t *bits);
int fabric_sgi_uart_level(struct fabric_sgi_controller *ctl, bool level);
int fabric_sgi_uart_enable(struct fabric_sgi_controller *ctl, bool enable);

/* The MMIO loop serializes register access and incoming console bytes. */
struct fabric_uart {
    uint32_t registers[19];
    uint8_t rx[16];
    unsigned rx_head;
    unsigned rx_count;
};

void fabric_uart_init(struct fabric_uart *uart);
size_t fabric_uart_receive(struct fabric_uart *uart, const uint8_t *data, size_t size);
bool fabric_uart_irq_level(const struct fabric_uart *uart);
int fabric_uart_mmio(struct fabric_uart *uart, uint64_t addr, uint8_t *data,
                     unsigned size, bool write, int console_fd);

#endif
