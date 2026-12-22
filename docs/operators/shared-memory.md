# Share memory between processes and guests

Two processes on one machine can map the same memory region, and two Wasm guests on one machine can map the same page. Use this when an application asks for shared memory itself, such as a counter or a ring buffer, and everything that maps it runs on one machine. Pick [Span](../span.md) to spread processes over machines. Span shares files, not memory.

The output below came from an Acer GN100 on December 14, 2026, with Fabric's product code at `ab02611f`.

## Share memory between host processes

The host demo needs Python 3 and a Node with `node:ffi`. On the Acer, Node 26.12 had it and Node 24.23 did not. Put that Node first on your `PATH`, then run:

```sh
npm run demo:shared-memory
```

```text
> unkernel-runner-lab@0.0.0 demo:shared-memory
> python3 demos/shared-memory/python_owner.py

Python wrote (10, 20, 30, 40) after Node mapped the region
Python read (20, 40, 30, 40) from the same mapping after Node doubled the first two values
```

Python creates the region, and Node maps it with `shm_open` and `mmap`. Node doubles the first two `uint32` values, and Python reads the same bytes. The block leaves out the two lines of Node's warning that FFI is experimental. Python removes the region when it exits, including after a failure.

## Share a page between two Linux guests

The guest demo needs Linux ARM64 with 4 KiB pages, and refuses to run on anything else. Docker runs it with the Node 26 image, without Node on the host:

```sh
docker run --rm --platform linux/arm64 -v "$PWD:/work:ro" -w /work node:26.13.1-bookworm \
	node --experimental-wasm-memory-control demos/shared-memory/separate-guests.mjs
```

```text
private: Python guest read [10 20 30 40], Node guest page [0,0,0,0]
shared: Python guest read [20 40 30 40], Node guest page [20,40,30,40]
```

The container mounts the checkout read-only, and `--rm` removes it when it exits. The first run pulls `node:26.13.1-bookworm`. The script gives the two guests a private page and then a shared page. The private page stays zero in the Node guest, and the shared page shows the Python guest's values in both.

## Memory across machines

In a span, `/dev/shm` is private to each member, so a region one member creates is not in the other.

A file on span storage can be mapped shared and writable by one member at a time. While one member holds such a mapping, `mmap` on another fails with `EAGAIN`. Applications must coordinate ordinary file writes with mapped writes.

- All publications and transport routes of an enrolled export owner share the claim. Independent providers that serve the same host file have independent claims.
- A live bound job keeps the claim through grant expiry and idle cleanup. Closing the file or retiring the mount releases it.
- With the standalone bearer-token filesystem server, orderly client cleanup closes the open files. If a client disappears without closing them, its claims last until the server shuts down.

The experimental [coherent KVM worker](../../native/coherent/README.md) boots one Linux kernel across two preprovisioned ARM64 hosts. An SDK session with [`memory: "coherent"`](node-and-federation.md#import-a-pinned-application-into-a-span-session) runs in that guest.

[What Span does not do](../span.md#what-span-does-not-do) · [Why each guest runs on one machine](../reference.md#why-each-guest-runs-on-one-machine) · [python_owner.py](../../demos/shared-memory/python_owner.py) · [separate-guests.mjs](../../demos/shared-memory/separate-guests.mjs)
