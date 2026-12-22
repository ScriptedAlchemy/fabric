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
