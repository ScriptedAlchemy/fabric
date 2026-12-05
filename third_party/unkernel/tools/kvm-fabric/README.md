# ARM64 KVM pair

This experimental board runs one Linux kernel on two ARM64 Linux hosts. Each uses KVM to execute 20 guest CPUs locally. CPU identifiers, the PL011 console and guest memory form one machine. Linux supplies the process, file and signal semantics inside it. The shell initramfs is ephemeral.

## Prepare the guest

Unkernel fetches Linux stable v7.3.4 at `7595a62d45ee1a2297eafa5f2ef5d0a45142d84d`. Its [kernel patch series](../../kernel/patches/linux/series) contains the ARM64 guest changes. Use the existing prepared Unkernel kernel checkout, or prepare a fresh one as follows. Set `uk` to the Unkernel subtree and `linux` to an empty guest build directory.

```sh
git init "$linux"
git -C "$linux" fetch --depth=1 https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git 7595a62d45ee1a2297eafa5f2ef5d0a45142d84d
git -C "$linux" checkout --detach FETCH_HEAD
while IFS= read -r patch; do
    git -C "$linux" am "$uk/kernel/patches/linux/$patch" || exit 1
done < "$uk/kernel/patches/linux/series"
```

After all patches apply, build the guest and its serial shell:

```sh
mkdir -p "$linux/out"
cp "$uk/tools/kvm-fabric/guest-test.config" "$linux/out/.config"
make -C "$linux" O="$linux/out" ARCH=arm64 olddefconfig
make -C "$linux" O="$linux/out" ARCH=arm64 -j"$(nproc)" Image
"$uk/tools/kvm-fabric/mk-shell-initrd.sh" /path/to/static/arm64/busybox shell.cpio.gz
```

The build uses GCC, make, flex, bison, bc and the openssl and libelf development headers. The initramfs recipe needs GNU cpio, gzip, file and a static ARM64 BusyBox with ash, mount, setsid, cttyhack and poweroff. Stage the Image and initramfs in the primary's work directory. The kernel configuration is intended for a small console test. Maintainers edit Linux in the prepared Git checkout and export the commits with Unkernel's `kernel/build.sh patches` workflow. Host monitor and federation changes are normal source commits.

## Prepare the providers

Both hosts need compatible ARM64 CPUs, a matching counter frequency, KVM with ARM SMCCC filtering, an in-kernel VGICv3, userfaultfd for kernel-originated shmem faults, and RDMA verbs. The measurements use two GB10s with 64 KiB host pages. The primary allocates sparse guest RAM. Inactive and shared copies still consume host memory when touched. A configuration's advertised RAM is not a measured working-set capacity.

On each ARM64 Linux member, build `make cluster-run` in this directory with Linux userspace headers, libfdt and pthreads. Build `native/rdma-link.cc` with `c++ -O2 -std=c++17 rdma-link.cc -libverbs -o rdma-link`. Put both executables in the member's work directory. The Node remote's `build:native` step also generates these artifacts when the Linux development headers are installed. Both members must run identical worker versions.

Use a controller account that can access its RDMA device. The worker needs access to /dev/kvm and to kernel-originated userfaultfd faults. Use an existing permitted device or a narrowly provisioned worker. On the Sparks, verification used the existing kvm group and only CAP_SYS_PTRACE in the worker's capability set. The launcher accepts a trusted operator-supplied `--worker-prefix` for installations that need it. Each worker runs in a private directory with two preconnected sockets. No public command listener is installed.

## Enter the shell

Build the federation remote and its native assets for the controller machine to use the JavaScript entry in the root README. The equivalent command below can run on macOS or Linux with Python 3.11+ and management access to both providers.

```sh
python3 demos/cluster/native-kvm-pair.py \
  --primary-controller 'ssh -T spark-a' --primary-dir /opt/fabric \
  --peer-controller 'ssh -T spark-b' --peer-dir /opt/fabric \
  --device rocep1s0f1 --gid-index 5 --ram-mib 256 \
  --image Image --initrd shell.cpio.gz
```

Use each provider's actual interface, port and GID index. The terminal receives guest output directly. Ctrl+C goes to the guest in interactive mode, Ctrl+] disconnects, and `poweroff -f` stops both fragments. For a noninteractive run use `--command 'cat /sys/devices/system/cpu/online'`. Its exit status propagates to the caller. Optional LZ4 page compression negotiates per pair with `--compression lz4`. The default is raw transmission.

Fabric exposes two NUMA nodes by default for paired guests with at least 256 MiB of RAM. CPUs 0–19 and the first half of guest RAM start on the primary. CPUs 20–39 and the second half start on the peer. Linux applies its own CPU scheduling and local memory allocation, and both nodes keep access to all guest RAM. Build the guest with `CONFIG_NUMA` and keep the kernel and initramfs small enough to fit in the primary half. Guests below 256 MiB default to a single memory node. Use `--no-numa` or `kvmPair.numa: false` for an explicit single node, including when using an older guest kernel or comparing layouts. Verify the CPU lists and distances under `/sys/devices/system/node/` after boot.

Use `--rdma-poll-us 40` or `kvmPair.rdmaPollUs: 40` to poll briefly for RDMA completions before blocking. Polling trades host CPU time for faster notification. Vary polling and NUMA independently when comparing runs.

## Execution and coherence

Linux PSCI requests start each CPU on its owner. The guest GIC hook forwards interprocessor interrupts, and a private maintenance vCPU on each member completes remote stage-1 translation invalidations. KVM clock offset calibration aligns the virtual counter at startup. Longer-term clock drift is unmeasured. Both machines use the same guest physical addresses. The shmem pager allows concurrent read replicas when both sides support write-protect mode. A writer must acquire exclusive ownership and invalidate all remote readers first. The protocol fences the worker on a failed or invalid memory stream.

For the physical evidence and scope see the records in [cluster results](../../../../demos/cluster/results/). An exclusive-only pager also passes the atomic probe, but it makes copies of read-mostly operating-system page tables bounce between hosts. A shared guest still pays the full network round trip when two CPUs on different hosts modify the same page. The local Node and browser Wasm backends remain available through `machine.boot()`.
