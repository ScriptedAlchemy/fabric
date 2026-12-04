/* Position-independent EL1 payload. The host copies these bytes to executable guest RAM. */
.section .rodata.fabric_vcpu_probe,"a",%progbits
.balign 4
.global fabric_vcpu_probe_start
.global fabric_vcpu_probe_end
fabric_vcpu_probe_start:
    mrs x1, mpidr_el1
    and w2, w1, #0xf
    ubfx w3, w1, #8, #8
    orr w1, w2, w3, lsl #4
    cmp w1, w0
    b.ne 3f

    mov x2, #0x40010000
    mov w3, #128
1:  ldaxr w4, [x2]
    add w4, w4, #1
    stlxr w5, w4, [x2]
    cbnz w5, 1b
    subs w3, w3, #1
    b.ne 1b
    dsb sy
    b 4f
3:  mov w1, #-1
4:  mov x2, #0x10000000
    str w1, [x2]
5:  wfi
    b 5b
/* Both physical members must enter guest code before either can finish. */
.global fabric_vcpu_probe_concurrent
fabric_vcpu_probe_concurrent:
    mov x6, #0x40030000
    mov x7, #0x40040000
    cmp x0, #20
    b.lo 6f
    mov x8, x6
    mov x6, x7
    mov x7, x8
6:  cbz x0, 7f
    cmp x0, #20
    b.ne 8f
7:  mov w8, #1
    stlr w8, [x6]
8:  ldar w8, [x7]
    cbz w8, 8b
    cbz x0, 9f
    cmp x0, #20
    b.ne fabric_vcpu_probe_start
9:  mov x6, #0x40010000
    add x6, x6, #4
    cmp x0, #20
    cset w7, eq
    mov w9, #16
/* The two leaders alternate writes on the atomic counter's physical page. */
10: ldar w8, [x6]
    cmp w8, w7
    b.ne 10b
    add w8, w8, #1
    stlr w8, [x6]
    add w7, w7, #2
    subs w9, w9, #1
    b.ne 10b
    b fabric_vcpu_probe_start
fabric_vcpu_probe_end:
.section .note.GNU-stack,"",%progbits
