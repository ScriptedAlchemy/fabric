# Coherent Linux guest over two ARM64 KVM hosts

The standalone worker runs one patched Linux kernel across two preprovisioned
hosts. Each worker runs its assigned vCPUs under KVM. Linux sees two NUMA nodes
in one physical address space. Programs use ordinary Linux memory, atomics,
futexes and the guest filesystem. The command guest boots from an ephemeral
initramfs with a serial console.

The worker recovers the native KVM board removed in
[`e170dc02`](https://github.com/ScriptedAlchemy/fabric/commit/e170dc02).
The [earlier experiment archive](https://github.com/ScriptedAlchemy/fabric/blob/1fb98237c7a5ff7601516481b2457f6775720924/demos/cluster/BENCHMARKS.md#historical-last-shared-guest-trials)
also covers the separate Wasm pager. This worker reuses the native board's
PSCI, interrupt and TLB forwarding. Each member owns a designated range at
boot. A pager can read or move a page at any guest physical address. Writers
invalidate the other member's stage-2 mapping before transferring authority.
Transfers discard the old backing after sending the bytes. When both members
support shmem write protection, read replicas consume space within each
member's backing limit.

Both members agree on their starting ranges, CPU layout and host page size.
Each worker bounds materialized guest RAM to its assigned MiB, including
replicas. This limit covers shmem pages and excludes worker metadata. A member
that runs out of backing ends the guest. Linux's first-touch placement helps
keep each member's working set local. The worker has no eviction or rebalancing
policy to accommodate first-touch skew. Loss of a stream or a partial page
transfer exits the worker and tears down the guest. A successful command
requires the serial exit marker, both workers' clean exits and the pagers'
shutdown handshake.

## Build and run

Use two compatible ARM64 Linux KVM hosts with the same host page size, matching
counter frequency, in-kernel VGICv3, ARM SMCCC filtering and access to
kernel-originated userfaultfd faults. Use a provisioned `/dev/userfaultfd`,
or a supervisor that opens that device on fd 5 before dropping privileges and
sets `FABRIC_COHERENT_UFFD_DEVICE=5`. Pass that supervisor with
`--member-prefix`. The controller needs Python 3.11+ and
OpenSSH with already trusted host keys and Unix socket forwarding on both
hosts. The launcher accepts one to twenty vCPUs per member. Both workers need
the same build.

On ARM64 Linux, install a C toolchain, libfdt development headers, and the Linux
kernel build dependencies. Build the worker, probe and command guest from a
checkout. Use GNU cpio and a static ARM64 BusyBox.

```sh
make -C native/coherent all check
curl -fLO https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-7.3.10.tar.xz
native/coherent/build-image.sh linux-7.3.10.tar.xz Image
native/coherent/mk-shell-initrd.sh /path/to/busybox shell.cpio.gz native/coherent/coherent-guest-probe
```

Copy `fabric-coherent-worker` and `member.py` to a private directory on each
host. Copy `Image` and `shell.cpio.gz` to the primary. The controller relays
the independent RAM and control streams over the hosts' authenticated SSH
connections.

```sh
python3 native/coherent/run.py \
  --primary primary-host --primary-workdir /path/to/coherent \
  --peer peer-host --peer-workdir /path/to/coherent \
  --image /path/to/coherent/Image --initrd /path/to/coherent/shell.cpio.gz \
  --primary-mib 128 --peer-mib 128 --timeout 240 \
  --command 'coherent-guest-probe 0 1 80'
```

The probe requires both pinned threads to increment one heap atomic, counts a
real futex wake on the other vCPU, and checks a rename and shared mapped file
write through the same kernel. Each thread faults and checks its own 80 MiB
allocation and reads from the other thread's allocation. It prints the boot
ID, CPU IDs, final counter and verified working bytes. The workers report peak
backing bytes and ownership transfers at shutdown. The [physical run
record](../../demos/cluster/results/coherent-kvm-pair-2026-12-21.json) includes
the 160 MiB run and a separate member-loss check.

## Scope

Membership is fixed at boot and managed by the operator. The backend has no
Fabric enrollment, fleet admission, native supervisor or SDK entry point.
The guest currently has a command console and in-guest filesystem. Persistent
block devices, project mounts, networking, live membership changes, mixed
architectures, recovery, and bulk capacity under host pressure are outside this
backend's current scope.
