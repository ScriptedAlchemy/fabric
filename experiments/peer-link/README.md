# Peer-link phase 0

This experiment measures open-handle reads over RoCEv2. It builds an addon separately from Fabric's public build. Two scratch providers use pinned TLS to bind one small queue pair and one bulk queue pair to the peer. Each queue pair has eight request credits. The engine owns each registered descriptor and orders reads, truncation and close. By default, its progress thread polls for a 200 µs tail. The requester can poll for up to 25 µs before using a promise.

Both queue pair classes authenticate headers. The small class also authenticates bodies. The direct RoCEv2 bulk class carries bodies without a tag.

Build with the Node installation that runs the benchmark.

```sh
node experiments/peer-link/build.mjs
```

Set `PEER_LINK_BUILD_GUEST=1` for the optional static guest read program. Run that build on an ARM64 host for the ARM64 Wasm kernel. The guest reads through its filesystem callback into a host-owned buffer. Only the engine's own buffers are registered with the NIC.

Use two owner-only, disposable `FABRIC_HOME` directories. Run `providerIdentity()` from `@fabric/provider/provider-identity` once in each and exchange the identity IDs. On each host, give the provider and the benchmark the same JSON document with these fields.

| Field | Value |
| --- | --- |
| `local` | Local IPv4 address on the cable |
| `device` | Active RoCEv2 device for that local address |
| `port` | A free TLS port on the local address |
| `prefix` and `mbps` | Cable prefix length and link speed in Mb/s |
| `peerAddress` | IPv4 address at the other end of the cable |
| `peer` | The other provider's `id`, HTTPS `url` and `links` advertisement |
| `baseline` | Absolute path to the installed checkout with its CLI, package and native builds |

Run both providers from the worktree. The comparison routes load the installed filesystem and RoCEv2 code into the scratch providers. Each scratch provider checks its pinned peer against a local allowlist. A comparison run measures the installed mount protocol with exporter-local membership, the seed-exporter case in a live fleet.

```sh
FABRIC_HOME=/path/to/scratch/home node experiments/peer-link/provider.mjs peer.json
```

Run the following commands on one host at a time with its own configuration. Run the matrix once in each direction.

```sh
FABRIC_HOME=/path/to/scratch/home node experiments/peer-link/bench.mjs peer.json matrix > matrix.jsonl
FABRIC_HOME=/path/to/scratch/home node experiments/peer-link/bench.mjs peer.json poll > poll.jsonl
FABRIC_HOME=/path/to/scratch/home node experiments/peer-link/bench.mjs peer.json check > checks.jsonl
FABRIC_HOME=/path/to/scratch/home node experiments/peer-link/bench.mjs peer.json wasm > wasm.jsonl
```

The matrix emits one row per completed arm. It runs 1,000 warmups and 10,000 timed reads per arm. A paced arm waits at least 1 ms before each single read or group of four. In a four-request native arm, the requester posts all four reads before it spins or awaits completion. The echo returns a resident payload over the same native queues and skips file I/O. Packet transit, polling, response signing and scheduler delay share the round-trip remainder. The record distinguishes that remainder from time measured inside each host.

The polling comparison varies the exporter's policy and holds the requester at a 200 µs progress tail and a 25 µs caller spin. It measures one 4 KiB read at a time with 1, 10, and 100 ms delays. It also measures an idle connection with one leased handle. The adaptive policy polls for 1.25 times the weighted recent request gap within a 0.2 to 20 ms range. The open-handle policy polls while a descriptor remains registered, including while no reads arrive. Each arm captures the progress threads' scheduler CPU time over its own host's elapsed time.

Terminate the scratch providers and remove their state, exports and remote build copy when finished. The installed provider services can keep running throughout.

## Check the engine before deployment

Use a scratch checkout with a built remote on Linux ARM64. Put the Node installation with headers on `PATH`.

```sh
scripts/peer-link-sanitizers.sh address
scripts/peer-link-sanitizers.sh thread
```

Each command replaces the scratch checkout's addon and its manifest digest. Both commands use GCC. The address run enables AddressSanitizer and UndefinedBehaviorSanitizer. The thread run uses `setarch -R` for its process tree and excludes uninstrumented modules from ThreadSanitizer's race detection. It launches QEMU without the sanitizer preload.

To build for a two-host run, copy the checkout into separate scratch directories on both hosts. Build the addon on each host.

```sh
FABRIC_PEER_SANITIZER=address,undefined node scripts/build-native.mjs
FABRIC_PEER_SANITIZER=thread node scripts/build-native.mjs
```

Set `PEER_LINK_ADDON` to the resulting absolute addon path and use the matching runtime preload. Run `predeploy-check.mjs LOCAL DEVICE DIRECTORY ACTION COUNT` on both hosts. Use an owner-only scratch `FABRIC_HOME` and an existing scratch `DIRECTORY` on each. The first line from each process is its pinned TLS address and identity. Send that line to the other process. Each input and output is one JSON line.

- `correct` checks four concurrent reads and writes of each size, walks 5,000 files and repeats truncate, close and expiry races `COUNT` times. `stress` opens, reads and closes files across twelve concurrent mounts for `COUNT` seconds. Both peers emit a configured message. Send both `{"direction":"requester"}`. Read both results before sending `{}` to release the sessions. Both peers then report the final resource counts.
- `cross` takes a starting timestamp from `{"startingAt":...}` on both hosts for each trial. Use a timestamp in Unix milliseconds. Wait for both peers to report the crossed dial and then send `{}` to both. Each peer advances its idle timer and reports the resource counts after closing the lane.
- `idle` waits for the real idle timer. Use the same configured and release messages as `correct`.
- `drop` opens a new session for each trial. After configuration, send one process `{"direction":"exporter"}` and the other `{"direction":"requester"}`. The exporter waits for the pre-syscall read gate before stopping the lane. Read the requester result, send `{}` to the exporter and read its final resource counts. Repeat for `COUNT` trials.
- `kill` uses a new process on each host for each trial. Send the same direction messages as `drop`. The exporter reports the held read and kills itself. Read both results and verify the exporter exited. Send `{}` to let the requester exit.

## Measure the bulk read and echo

Use two enrolled scratch providers that listen on the cable. Publish a scratch file named `source` with 2 MiB of byte `0x53` on each host. Grant the other provider access to the export. Set `FABRIC_HOME` for each provider and the requester it hosts. Set `PEER_LINK_ADDON` for the requester to the addon in its build manifest.

Run `node experiments/peer-link/profile.mjs requester EXPORT 5000` on the requester. Wait for its ready line. On the exporter, run `node experiments/peer-link/profile.mjs exporter PID` with the scratch provider's PID. Send the requester a newline to start the measured pairs. After it prints the sample array, take another exporter snapshot and close the requester's stdin. Repeat with the hosts reversed. Start the CPU load on the Acer only and end it after the runs at that level.

Each pair contains one product read and one native echo. They alternate order and use the same session, bulk lane and owned buffer path. The native timestamps separate post, exporter service, file read, requester copy and delivery to JavaScript. The wire and polling figure includes response posting and both hosts' completion polling. The snapshots read Linux's cumulative run-queue wait for the main and native progress threads. Those counters include wait outside individual requests.
