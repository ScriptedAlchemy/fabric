# Enroll two machines

A provider is the `fabric up` or `fabric join` process that makes one machine available for guest jobs. Enroll your machines first. [Span](../span.md) and every other mode that uses two machines starts from two enrolled providers. To try two providers on one machine first, follow the [tour](../tour.md). It checks placement and grants on one machine.

The enrollment below ran on two GX10s on December 14, 2026, at Fabric `cd324051`. Alpha is `node-alpha` and beta is `node-beta`. IDs are shortened, and the fabric and invite are shown as `lab`.

## Enroll a second machine

Use the same [full preview](../setup.md#install-a-pkgprnew-canary) or [source build](../reference.md#build-from-source) on both machines. Put `fabric` on the `PATH`, check the [host requirements](README.md#before-you-start) and make sure the machines can reach each other. For this native walkthrough, the full preview includes the [guest image and platform tools](../setup.md#enable-native-project-images). From source, build the ARM64 image with `scripts/build-native-vm-image.sh arm64`. Check that `fabric doctor` reports `native-vm` ready on each host.

Choose a new private `FABRIC_HOME` on each machine. An existing home keeps its enrollment, and a span uses all ready providers by default. Export it in every terminal you open on that machine, including the terminals for `fabric share` and for the jobs you submit. A command with another `FABRIC_HOME` does not reach this provider. On alpha, make the home and start the seed. Leave it running.

```sh
export FABRIC_HOME="$HOME/fabric-lab"
mkdir -m 700 "$FABRIC_HOME" &&
fabric up --fabric-name lab --name alpha --no-announce --memory-floor-mib 20480 --work-disk-mib 2048
```

`--no-announce` turns off local network announcements. The invite gives beta the seed address. `--memory-floor-mib 20480` keeps 20 GiB free for the other work on these shared hosts. Without it a provider keeps 5% of its memory limit free, and at least 1,024 MiB, so set it to what your machine must keep. `--work-disk-mib 2048` gives each native guest a 2,048 MiB work disk in place of the 8,192 MiB default.

Alpha is ready when it prints `Fabric lab provider alpha SHA256:6946…4428 at https://192.168.231.248:38977`. In a second terminal on alpha, export the same `FABRIC_HOME`, then write a one-use invite and check its mode:

```sh
fabric invite --out lab.invite
stat -c '%a %n' lab.invite
```

The invite command printed `Wrote a one-use invite to lab.invite`, and `stat` printed `600 lab.invite`. Copy the file to beta over a private channel such as `scp`. On beta, make a private home the same way, set the invite's mode and join within ten minutes. Leave beta running.

```sh
export FABRIC_HOME="$HOME/fabric-lab"
mkdir -m 700 "$FABRIC_HOME" &&
chmod 600 lab.invite &&
fabric join --name beta --invite-file lab.invite --no-announce --memory-floor-mib 20480 --work-disk-mib 2048
```

Beta printed `Fabric lab provider beta SHA256:76f8…b663 at https://192.168.231.63:39721`. Run `fabric ls` and the rest from the second terminal on alpha:

```text
PROVIDER  STATE  ID  BACKENDS
alpha  ready  SHA256:6946…4428  wasm,native-vm
beta  ready  SHA256:76f8…b663  wasm,native-vm
  Selects RoCEv2 10.203.0.2 to 10.203.0.1 on rocep1s0f1 with 0.018 ms RTT and 0.060 ms a frame at 200000 Mb/s. Initial probe took 11.922 ms. Lookup took 0.038 ms.
  Alternate RoCEv2 10.203.11.2 to 10.203.11.1 on roceP2p1s0f1 with 0.046 ms RTT and 0.088 ms a frame at 200000 Mb/s
```

Wait for `ready` on both rows before you submit work. The `Selects` line shows the link Fabric picked. The block leaves out the `Offers` lines and three `Alternate TCP` lines. This example disables discovery replies. If the seed must be reachable through a fixed firewall rule, set its endpoint before issuing invites, for example `--listen 192.0.2.10:47401`. Create a fresh invite for each provider. [Enrollment, restarts and routed networks](../../demos/fabric/MEMBERSHIP.md)

## Limit what a provider admits

This optional example uses a different setup. Its session ran at `ab02611f` with alpha started with `--memory-budget-mib 256` and beta with `--memory-budget-mib 384 --max-jobs 1`, so a refusal is easy to see. Those budgets admit none of the other examples. To repeat it, stop each provider with Ctrl-C and start it again with the same `FABRIC_HOME`, the same command and its budget flags. Leave `--invite-file` off beta's command, because a joined provider restarts without one. Afterwards, restart both without the budgets.

Run a job that fits beta's RAM budget and not alpha's:

```sh
fabric run --no-project --preset fleet --cpus 1 --memory-mib 384 -- uname -sm
```

The guest printed `Linux aarch64`. Run `fabric inspect JOB --json` with the job ID from the exit line to see `beta` in `receipt.provider.name`. Use `--report-fd 3` with `3>report.log` to save the report and JSON receipt during the run. A 512 MiB request fits neither budget, and Fabric names each cap when the queue deadline expires.

```sh
fabric run --no-project --preset fleet --cpus 1 --memory-mib 512 --deadline 1s -- uname -sm
```

```text
fabric: queued · alpha (ready): Admits up to 256 MiB per guest · beta (ready): Admits up to 384 MiB per guest
fabric: No provider admitted the job within the 1 s queue deadline. Pass --deadline to wait longer.
```

A job that no provider can take waits until its deadline and names the short resource. [Guest memory admission](../../demos/fabric/MEMBERSHIP.md#guest-memory-admission)

These flags on `fabric up` and `fabric join` set what a provider admits:

- `--memory-budget-mib N` caps the memory active guests [count for](#memory-of-running-guests). Without it the provider leaves 10% of its effective memory limit for the host.
- `--memory-floor-mib N` keeps that much live memory free for other work after a guest starts.
- Fabric sets the slot limit from the CPUs available to the provider at startup. Use `--max-jobs N` only to lower that limit. For example, `--max-jobs 1` serializes all guest and workspace jobs, even on a 20-core host. Remove it from the service arguments and restart the idle provider to restore automatic sizing.
- `--max-runtime 8h` lets a job run for up to eight hours. The default is one hour. Set a whole number of seconds on each provider. The runtime can exceed 24 hours. Mount grants limit when a job can bind a mount, independently of how long the job can run. A shorter job timeout still applies. Check `fabric status` for each provider's limit.
- `--work-disk-mib N` sizes each native guest's [work disk](../reference.md#work-disks). The provider checks free space above its disk floor, subtracts pending root uploads and counts idle images it can reclaim. `fabric status` reports a shortfall. The scheduler skips that provider for native jobs until space returns. The provider checks again when it allocates the disk.
- `--guest-connection-rate N` limits how many new internet connections a second native guests open, all of them together. The default is 20, with up to five seconds' worth at once after a quiet spell. Some clients retry a reset connection at once, thousands of times a second, and a home gateway stops answering everyone. A connection over the limit waits, so the guest sees a slow connect and never a reset. Local, tailnet and open connections are exempt. Jobs that share a guest take turns by their address in it. One that used more than 20 seconds' worth of the limit within about a minute only gets what the others leave, so a job stuck in reconnects slows itself. Machines behind one gateway each have their own limit. Raise it on a host in a datacentre.

A free slot can hold one job. Its CPU and memory needs still have to fit. For example, a 20-core provider can take at most five four-CPU jobs, even with 20 free slots. Fabric checks current reservations and host memory before admitting each job. It prefers machines with spare CPU when choosing where to run. A native guest also needs space for its work disk.

Use [a checked plan](../project-commands.md#choose-where-to-run) to see how many jobs of a given size fit the advertised capacity. A GitHub Actions runner registration takes one workflow job at a time. That limit is independent of the provider's slots.

Fabric reuses each host memory sample for 250 ms. On Linux it uses `MemAvailable` less the kernel's misc reclaimable pool, capped by the provider's cgroup limit. A GPU driver can hold most of a host's memory in that pool and returns it slowly. On macOS it adds free, inactive and purgeable pages from `vm_stat`. macOS can reclaim some cached pages, so free pages alone understate available memory. Check Memory Pressure in Activity Monitor separately. A Mac under pressure can still report guest capacity. Raise the floor to reserve more for other work.

A provider also stops taking new guests while its host is short of memory: when Linux tasks spend 10% of the time stalled on memory, when the host swaps out more than 1,024 pages a second for two seconds, or when macOS reports memory pressure. Running guests continue, and admission resumes after ten calm seconds. Linux can stall and swap while plenty of memory is free, because the free memory is in pieces too small for the request. So while available memory exceeds the floor by at least 5% of the host's memory (1 GiB on small hosts), swap-out does not count and stalls count from 40%. `Fabric admission:` lines in the provider's log give the reason.

If the sample fails, the provider reports zero headroom and refuses new guest jobs with `Unknown available host memory` until a later sample succeeds. Running guests continue.

### Memory of running guests

A new guest counts for all the RAM it declares. On Linux with KVM, once the provider has measured it for five minutes, it counts for its highest use in the last five minutes plus a quarter of its declared RAM, with at least 2 GiB of that headroom. A guest that declares 96 GiB and peaks at 20 GiB then counts for 44 GiB. File cache is part of its use. A guest gives cold cache back a little at a time, half of it in about two minutes, and stops while running work still reads it. Guests on macOS and Wasm guests always count in full, and so does a guest whose memory the provider cannot read.

Together, guests can declare up to twice the memory budget. If they all grow and the host's available memory falls below half the memory floor, the provider ends guests until it recovers, starting with the newest one it admitted on memory that others had declared but not used. That job ends as `lost` and its reason names the memory left. A guest whose declared RAM fitted when it started is never ended this way. `--memory-budget-mib` also limits the largest single guest, so raise it for one nearly as large as the machine.

If the host still runs out, the kernel ends a guest before the provider and other programs. The systemd service then restarts, which ends its other guests too.

## Remove a machine

Skip this step while you still need beta. Revoking it removes it from the fabric. You will need a new invite to join again. To remove it, use beta’s full ID on the seed.

```sh
beta_id=$(fabric ls | awk '$1 == "beta" { print $3 }')
fabric revoke "$beta_id"
fabric ls
```

In the `ab02611f` session the seed printed `Revoked SHA256:8f56…e840`, and the next listing showed alpha alone.

## Stop and clean up

When you finish, press Ctrl-C in each provider’s terminal and delete both copies of the spent invite. Keep each `FABRIC_HOME`. It holds the machine's identity, its enrollment and its cached images, and a provider you have not revoked rejoins without a new invite. To keep a provider running and restart it after a failure, install the per-user service. This session did not use one. [Stay joined](../reference.md#stay-joined)
