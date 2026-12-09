# Peer-link phase 0

This experiment measures open-handle reads over RoCEv2. It builds an addon separately from Fabric's public build. Two scratch providers use pinned TLS to bind one small queue pair and one bulk queue pair to the peer. Each queue pair has eight request credits. The engine owns each registered descriptor and orders reads, truncation and close. Its progress thread polls for a 200 µs tail. The requester can poll for up to 25 µs before using a promise.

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
FABRIC_HOME=/path/to/scratch/home node experiments/peer-link/bench.mjs peer.json check > checks.jsonl
FABRIC_HOME=/path/to/scratch/home node experiments/peer-link/bench.mjs peer.json wasm > wasm.jsonl
```

The matrix emits one row per completed arm. It runs 1,000 warmups and 10,000 timed reads per arm. A paced arm waits at least 1 ms before each single read or group of four. In a four-request native arm, the requester posts all four reads before it spins or awaits completion. The echo returns a resident payload over the same native queues and skips file I/O. Packet transit, polling, response signing and scheduler delay share the round-trip remainder. The record distinguishes that remainder from time measured inside each host.

Terminate the scratch providers and remove their state, exports and remote build copy when finished. The installed provider services can keep running throughout.
