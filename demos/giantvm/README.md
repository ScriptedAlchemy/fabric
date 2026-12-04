# GiantVM two-node pilot

Use two disposable x86 Linux KVM hosts with a private network for the DSM transport. The upstream kernel configuration requires Intel KVM for interrupt forwarding. Check that each host can actually run a nested guest before interpreting distributed results. The Linux kernel below is for the two disposable hosts. The inner application guest uses an ordinary distribution kernel.

1. Build the GiantVM kernel at `46e1874790e0eceb59c3386bca027a8a743bb2db`. Starting from `x86_64_defconfig`, enable `KVM`, `KVM_INTEL`, `KVM_DSM_IRQ_FORWARD` and `KVM_DSM`. For the AMD pilot both vendor KVM drivers were built in. The build used `CONFIG_WERROR=n`. Boot this bzImage only in the disposable machines. Check `/dev/kvm` on each, including whether `KVM_CREATE_VM` succeeds.
2. Build matching GVM-QEMU `da3f3b05d23ba714a3e961f80c059c376007d7d7` using `configure --target-list=x86_64-softmmu --without-default-features --enable-kvm --enable-pixman --disable-tcg --disable-docs --disable-tools --disable-werror --disable-download` and `ninja qemu-system-x86_64`. Its Meson subprojects must already be present at their pinned revisions when configuring offline. Stage the executable, runtime libraries, matching `pc-bios`, and the same inner Linux kernel and initramfs on both hosts. The static binary linked from the upstream README identifies itself as `f7a7c482a9`; later source commits changed the DSM interrupt ABI.
3. Give the two private interfaces distinct IPs and check that they can reach each other. Run this command on both disposable hosts, setting `first=0` on the first host and `first=2` on the second. The pilot used no writable disk. The initramfs included BusyBox, a small pinned-CPU shared-counter check and `hash-control.sh`.

```sh
"$QEMU" -no-user-config -nodefaults -display none -monitor none -serial stdio \
  -machine kernel-irqchip=split -enable-kvm -smp 4 -m 768 \
  -kernel "$INNER_KERNEL" -initrd "$INNER_INITRD" \
  -append 'nokaslr console=ttyS0 rdinit=/init panic=-1' -L "$PC_BIOS" \
  -local-cpu "cpus=2,start=$first,iplist=$FIRST_IP $SECOND_IP"
```

Both nodes must report their complementary CPU ranges. Count the trial only after the inner guest reports CPUs 0–3 and validates execution and shared data on each CPU. The pilot's ordinary counter check forked four workers, pinned each to its requested CPU with `sched_setaffinity`, and had each atomically add 128 to the same anonymous shared mapping. The expected total was 512.

Run `sh /hash-control.sh` inside the inner guest. It times four CPU-pinned workers hashing the same 4 MiB file eight times each, verifies all 32 lines, and prints the manifest digest. Expect `7a61c824b418b98b87b6742e9301f3e14b939bc7de8ac40679dc2f1eb564fdd5`. For the local control keep the same binary, inner kernel, initramfs, four vCPUs and memory. Compare timings only if both layouts pass the checks. Tear down the disposable hosts and remove their build and runtime staging.
