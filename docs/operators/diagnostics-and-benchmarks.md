# Check health and measure

`fabric doctor` says what this machine can run, a receipt says where one job ran, and `fabric bench` writes a record of a comparison. Use them before you pick [Span](../span.md) or a fleet job, to check that both machines are ready and that a number you quote came from two machines.

The output below came from an Acer GN100, `node-gamma`, on December 14, 2026, with Fabric's product code at `ab02611f`. IDs and hashes are shortened.

## Read doctor

```sh
fabric doctor
```

```text
Node.js v24.23.0
Fabric 0.0.0 from the checkout at /home/you/fabric
wasm (emulated) ready. Kernel SHA-256 c80d14dd…2335
native-vm (native) ready via kvm. Image SHA-256 2ffb988d…0d3d. Guest pages 4 KiB
Transport 127.0.0.1 TCP
Transport 10.203.12.2 TCP and RoCEv2 on rocep1s0f1 at 200000 Mb/s
```

- The `native-vm` line means this machine can boot a KVM guest from the image with that hash. Before the image was built, the same line read `native-vm (native) unavailable. ENOENT: no such file or directory, open '…/build/native-vm/arm64/manifest.json'. Run scripts/build-native-vm-image.sh arm64`.
- Each `Transport` line is an address this machine offers. The block shows two of eleven.
- `fabric ls` lists the ready providers and the link between them, and `fabric route NAME` prints the selected route as JSON. [Providers](providers.md)

## Read a receipt

Every run ends with one line on stderr, such as `fabric: exit 0 · node-gamma wasm · 1.1 s · fabric explain 84fff0b0`. It gives the guest's exit status, or the job state when the guest reported none, such as `refused` or `lost`. Use `fabric inspect JOB --json` for the saved receipt. To capture the JSON during a run, give `--report-fd` an open descriptor.

```sh
fabric run --preset portable --report-fd 3 -- echo receipt-check 3>receipt.txt
sed -n 's/^fabric: receipt //p' receipt.txt
```

```text
{"job":"84fff0b0-…c759","provider":{"id":"SHA256:6e9cfe01…d787f","name":"node-gamma"},"timings":{"startupMs":1047.809829,"queuedMs":0,"bootMs":989.776796,"execMs":9.047618000000057,"stopMs":16.419037000000117},"decided":{"provider":"pinned","backend":"pinned"},"transfers":[],"kind":"guest","backend":{"kind":"wasm","cost":"emulated","wasmKernel":"c80d14dd…2335","jit":true},"placement":{"onlineCpus":20,"cpuList":"0-19","memoryMiB":1820}}
```

`provider.name` names the machine that ran the job. Here it is the hostname because the machine was not enrolled. `backend.kind` is `native-vm` or `wasm`. When `local` falls back to Wasm, Fabric prints the reason on stderr. `placement` gives the guest's vCPUs and memory. `transfers` lists job submissions, root uploads, remote mounts and direct Span stream links. A fleet submission uses TLS even on the same host. A local run has no transfers. A span receipt lists each member, and the [receipt helper](../span.md#count-the-cores) sums their vCPUs. `fabric span --record FILE` saves the root and each process placed on another member as JSON Lines. `fabric batch FILE --json` writes one object per job and a summary.

## Measure a mode

`fabric bench MODE --rounds N --out DIR` runs the same work in each arrangement and writes a record. It exits 0 when every arm passed, 1 when a run failed, 2 on a usage error and 3 when the record skipped an arm with its reason.

| Mode | Compares |
| --- | --- |
| `fleet` | One provider with every ready provider, on 24 digest-checked jobs. Wasm unless you pass `--backend native-vm` |
| `span` | One guest, a wider guest, a span and independent fleet jobs |
| `workspace` | One worktree owner with several |
| `mount` | A guest beside an export with one on another provider |
| `local`, `portable`, `browser` | The guests of this machine, and the browser guest in headless Chromium |
| `speed` | Host ceilings, links, Fabric reads, root transfers and guest I/O |

Try a mode first with two providers on this machine:

```sh
fabric bench fleet --local-providers 2 --rounds 1 --out ./bench-fleet
```

```text
24 digest-checked jobs · arm order one, all
Fleet comparison unavailable. The selected providers represent fewer than two distinct hosts.
one
  24 independent jobs: wall 1906.28 ms (1 run)
all
  24 independent jobs: wall 2900.42 ms (1 run)
Selected providers
  LOCAL-SOCKET MEASUREMENT — NOT A HARDWARE RESULT
  fleet-1: linux/arm64, Acer Veriton GN100, 20 cores, ID 15dfc6cf…d4857; load 28.87, 38.19, 39.83
  fleet-2: linux/arm64, Acer Veriton GN100, 20 cores, ID 15dfc6cf…d4857; load 28.87, 38.19, 39.83
Record written to /home/you/fabric/bench-fleet/fleet-2026-12-14T08-18-54.015Z-6001…60f9.json
```

The block omits blank lines, per-round lines and the `Does not show` list. Both providers ran on one machine, so the two arms do not compare physical hosts. In this run `all` was slower than `one`. In another run it was faster, 1,660.71 ms against 2,228.88 ms. The record sets `network` to `local-socket`. The run checks that all 24 jobs ran and that each output matched its digest.

## Compare machines

A number you can quote needs providers on two physical machines. Before you report it, confirm from the record that each machine is a distinct host, that each did useful work, and that the combined output verified. A controller or an exporter alone does not count.

```sh
ORIGIN=alpha PEER=beta
fabric bench fleet --backend native-vm --rounds 3 --out ./fleet-native
fabric bench span --workload hash --backend native-vm --job-mib 64 \
	--provider "$ORIGIN" --provider "$PEER" --cpus 5 --memory-mib 1024 \
	--matched-controls --rounds 3 --out ./span-native
```

`ORIGIN` and `PEER` name two enrolled providers on different machines. The Span hash example checks placement with 5 vCPUs per guest, 5 on one host and 10 across two. The fleet arm `all` uses every ready provider. For a one-versus-two comparison, have exactly two ready providers on different machines. Read `fleetComparison` and `jobsByHost` in a fleet record, and the `comparisons` rows in a span record. Rerun the span command with the same `--out` to fill in its missing runs. A fleet rerun measures again and writes a new record. [One machine versus two](../reference.md#one-machine-versus-two) · [Run a comparison](../reference.md#run-a-comparison) · [Published measurements](../../demos/cluster/BENCHMARKS.md)

Delete the `--out` directories you no longer need. Loopback runs stop the providers they started. `npm test` runs the Node, Federation and browser test projects, and `npm run gate` adds a clean build, the demos and the native VM checks. [Test the checkout](../reference.md#test)
