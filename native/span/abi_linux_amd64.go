package main

// The x86-64 user ABI. An exec made through the i386 or x32 entry points has other numbers, so the filter lets it run
// in its caller's guest.
const (
	sysSeccomp      = 317
	sysMemfdCreate  = 319
	sysSetns        = 308
	nrExecve        = 59
	nrExecveat      = 322
	auditArch       = 0xC000003E // AUDIT_ARCH_X86_64
	kernelLargeFile = 0o100000   // O_LARGEFILE as fdinfo shows it
)

// The ways a process enters the kernel here: 64-bit, with its x32 numbers, and i386.
var entries = []entry{
	{arch: auditArch, ioctls: []uint32{16, 0x40000000 | 514}, other: []uint32{fileSetattr, 0x40000000 | fileSetattr}},
	{arch: 0x40000003, ioctls: []uint32{54}, other: []uint32{fileSetattr}},
}
