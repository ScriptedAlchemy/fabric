# Quarantined multi-host experiments

This directory holds the former two-member and coherent-group guest runtime, paging transports, page directory, reserved CPU slots, region lending, and the measurement programs built on them. These files implement experiments, not public Fabric features.

No file under `federation/`, `scripts/`, `demos/`, or `packages/` imports from `lab/`. Public builds do not expose lab modules. Tests under `test/` may import them. The lab has a separate Rsbuild environment and Module Federation manifest, so the pair does not load the public machine remote.

## Boot the local pair

Build the experiment kernel with `lab/scripts/build-kernel.sh --numa-residency-memory64`, or use an existing image. Build the public and lab remotes, then build this host's native artifacts. The native build copies verified artifacts into both remotes.

```sh
npx rsbuild build
node scripts/build-native.mjs
```

Run the CPU scenario with four vCPUs per member and 2 GiB of guest RAM. This command uses local Unix sockets. It is not a hardware result.

```sh
SCENARIOS=cpu ROUNDS=1 CPUS_PER_MEMBER=4 PAIR_MEMORY_MIB=2048 \
  node lab/demos/fabric/scenarios.mjs \
  build/place/unkernel-numa-residency-memory64.wasm /tmp/pin-out/pin
```

The `one` and `two` arms must exit successfully with the same SHA-256 digest. `withPair()` in `lab/demos/fabric/local-pair.mjs` is the only pair boot path. Use its `meter` for pager counters and `cpuMask()` for CPU masks.

## Decision pending

One experiment must decide whether moving a running guest between machines needs page trading. Keep these internals only if that experiment needs them. The public API remains local-only under either outcome.
