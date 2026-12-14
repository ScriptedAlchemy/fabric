# Share memory between processes and guests

These demos map one memory region into two programs and check that a write by one is visible to the other. They run on one machine.

Fabric does not share memory between machines. In a [span](../span.md#what-span-does-not-do), `/dev/shm` is private to each member. A file on span storage can be mapped shared and writable by one member at a time: while one member holds such a mapping, `mmap` on another fails with `EAGAIN`.

All publications and transport routes of an enrolled export owner share the claim. Independent providers serving the same host file have independent claims. A live bound job retains the claim through grant expiry and idle cleanup. Closing the file or retiring the mount releases it. Applications must coordinate ordinary file writes with mapped writes. With the standalone bearer-token filesystem server, orderly client cleanup closes the open files. If a client disappears without closing them, its claims persist until the server shuts down.

| Demo | Sharing | You need |
| --- | --- | --- |
| [Host processes](#share-memory-between-host-processes) | Python and Node on the host map one POSIX shared-memory object | Python 3 and a Node with `--experimental-ffi`, tested with Node 26 |
| [Two Linux guests](#share-a-page-between-two-linux-guests) | Two guests map one page, and a second page stays private | Docker that runs `linux/arm64` with 4 KiB pages |

## Share memory between host processes

From the checkout root, with the Node that supports `--experimental-ffi` first on your `PATH`:

```sh
npm run demo:shared-memory
```

Python creates the region and starts a Node process that maps it. Python writes four numbers, Node doubles the first two and Python reads them back. It prints:

```text
Python wrote (10, 20, 30, 40) after Node mapped the region
Python read (20, 40, 30, 40) from the same mapping after Node doubled the first two values
```

Python removes the shared-memory object when it exits, including after a failure.

## Share a page between two Linux guests

From the checkout root, in a host terminal:

```sh
docker run --rm --platform linux/arm64 -v "$PWD:/work:ro" -w /work node:26.13.1-bookworm \
	node --experimental-wasm-memory-control demos/shared-memory/separate-guests.mjs
```

The container mounts the checkout read-only. The script boots a Python guest and a Node guest. It first checks that a page each guest creates under one name stays private, then that both guests see the same values in a page they share. It prints:

```text
private: Python guest read [10 20 30 40], Node guest page [0,0,0,0]
shared: Python guest read [20 40 30 40], Node guest page [20,40,30,40]
```

The script refuses to run unless the platform is Linux ARM64 with 4 KiB pages. `--rm` removes the container when it exits.

## Go further

- [Host example source](../../demos/shared-memory/python_owner.py) and [guest example source](../../demos/shared-memory/separate-guests.mjs).
- [What was tried for memory shared across machines, and why it was removed](../reference.md#what-was-removed-and-why).
- [How thread migration with shared pages compared with Span](../span.md#popcorn-linux-and-span).
