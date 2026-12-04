.section .rodata.fabric_exec,"a",%progbits
.balign 4
.global fabric_exec_start, fabric_exec_end
fabric_exec_start:
    mov x24, x0
    mov x1, #0xff
    msr mair_el1, x1
    mov x1, #0x3519
    movk x1, #0x80, lsl #16
    msr tcr_el1, x1
    mov x1, #0x40000000
    add x1, x1, #1, lsl #12
    msr ttbr0_el1, x1
    dsb ish
    isb
    mrs x1, sctlr_el1
    orr x1, x1, #1
    orr x1, x1, #4
    orr x1, x1, #0x1000
    msr sctlr_el1, x1
    isb
    cmp x24, #20
    sub x1, x24, #20
    csel x1, x24, x1, lo
    mov x21, #0x40200000
    add x21, x21, x1, lsl #6
    mov x22, #0x10000000
    b.hs 1f
    /* Replace "mov w0, #(11 + slot)" with "mov w0, #(29 + slot)". */
    add w2, w1, #29
    mov w3, #0x52800000
    orr w2, w3, w2, lsl #5
    str w2, [x21]
    dc cvau, x21
    dsb ish
    ic ivau, x21
    dsb ish
    isb
1:  blr x21
    str w0, [x22]
    b 1b
fabric_exec_end:
.section .note.GNU-stack,"",%progbits
