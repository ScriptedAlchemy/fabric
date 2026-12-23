package main

// The arm64 user ABI, which the Wasm kernel also reports to seccomp.
const (
	sysSeccomp      = 277
	sysMemfdCreate  = 279
	sysSetns        = 268
	nrExecve        = 221
	nrExecveat      = 281
	auditArch       = 0xC00000B7 // AUDIT_ARCH_AARCH64
	kernelLargeFile = 0o400000   // O_LARGEFILE as fdinfo shows it
)

// The ways a process enters the kernel here: 64-bit and 32-bit ARM.
var entries = []entry{
	{arch: auditArch, ioctls: []uint32{29}, other: []uint32{fileSetattr}},
	{arch: 0x40000028, ioctls: []uint32{54}, other: []uint32{fileSetattr}},
}
