# Measure peer hardware lane

These scripts reproduce the 2026-12-11 two-host measurements recorded in
`../results/measure-peer-71-transport-fallback-2026-12-11.json`,
`../results/measure-peer-68-mixed-rocev2-2026-12-11.json`, and
`../results/measure-peer-73-wake-latency-2026-12-11.json`.

Hostnames and addresses below are examples. Use your own SSH alias and interface address.

The lane used two ARM64 hosts on the direct `10.203.12.0/30` RoCEv2 cable.
The first host is the Acer exporter at `10.203.12.2`; the second is
`node-beta` at `10.203.12.1`. Provider homes and build clones were kept under
`~/fabric-hw/measure-peer-runtime`, `~/fabric-hw/measure-peer-spark-*`, and
`~/fabric-hw/measure-peer-gx-*`.

## Build the workload and cache evictor

On the Acer host:

```sh
cc -std=c11 -O2 -static -Wall -Wextra -Werror -pthread mixed.c \
  -o ~/fabric-hw/measure-peer-runtime/measure-peer-mixed
cc -std=c11 -O2 -static -Wall -Wextra -Werror evict.c \
  -o ~/fabric-hw/measure-peer-runtime/measure-peer-evict
```

Copy `measure-peer-mixed` into the read-write export before starting the
native guest. The formal #68 runs used the protocol-4 KVM image already
present in `~/fabric-hw/measure-span-23245/build/native-vm/arm64` on the
second host and `~/fabric-hw/measure-span-9014/build/native-vm/arm64` on the
Acer.

## Guarded windows

Run the outer window on the Acer under `~/fabric-hw/span-e/guard timed`.
The scripts invoke the second host's own guard for the nested two-host work.
Set `PEER_HOST` to the second-host SSH alias and point the directory files at
the two isolated clones:

```sh
export PEER_HOST=node-beta
export PEER_HOME=$(ssh "$PEER_HOST" 'printf "%s" "$HOME"')
export PEER_ADDRESS=10.203.12.1
export ACER_DIR_FILE=/tmp/measure-peer-acer-dir
export PEER_DIR_FILE=/tmp/measure-peer-member-dir

~/fabric-hw/span-e/guard timed measure-peer73-r1-new -- \
  bash 73-window.sh r1 new 240 60 60 20

~/fabric-hw/span-e/guard timed measure-peer68-r1-new -- \
  bash 68-native-window.sh r1 new 12 256
```

For the #73 application path, start the matching provider with
`--application-host app-host.mjs`. `app-client.mjs` is the client. The old
`d743b9ca` addon uses the four-argument ABI; the current addon uses the
admitted-bytes ABI. The client adapter supplies the lane-byte constant only
for the current `PeerSessions` memory policy and leaves call timing unchanged.

The result JSON files contain every retained run, counters, load samples,
transfer receipts, and the limitations that accompany the claims.
