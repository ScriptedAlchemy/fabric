# Importing services with Module Federation

The Python and Node services are **separate remotes**. Each has a Node script container and a browser ES module container, with its own manifest and content-hashed assets. A consumer can register either remote, both, or two different deployments. The examples use ordinary guest CPython and Node.js binaries.

| Import | What the caller gets |
| --- | --- |
| `python_service/machine` | `boot(options)` starts a fresh Linux VM. Use `vm.exec()` for your own command. A compatible Unkernel root image can be supplied through `distro`. |
| `python_service/startup` | `install(vm)` unpacks the publisher's read-only runtime archive into that VM. `start(vm)` installs and starts the example HTTP service. `launch(options)` boots a fresh machine and starts the service. |
| `node_service/state` | `resume(options)` downloads this publisher's checkpoint and returns an independent VM with the captured service process. Open a new connection with `vm.fetch()`. |

With these names registered in an ordinary Federation host, the following runs the caller's Python program and resumes a separate Node service.

```js
const machine = await federation.loadRemote("python_service/machine");
const python = await federation.loadRemote("python_service/startup");
const vm = await machine.boot({ memoryMiB: 512 });
try {
  await python.install(vm);
  const answer = await vm.exec("/runtime/lib/ld-linux-aarch64.so.1", [
    "--library-path", "/runtime/lib", "/runtime/bin/python3.11", "-S", "-c", "print(6 * 7)",
  ], { env: { PYTHONHOME: "/runtime" } });
  console.log(answer.stdout);
} finally { await vm.stop(); }

const state = await federation.loadRemote("node_service/state");
const node = await state.resume();
try {
  console.log(await (await node.fetch("http://127.0.0.1:8080/")).json());
} finally { await node.stop(); }
```

The default build exposes the machine. Set `UNKERNEL_REMOTE_NAME` to name a deployment, `UNKERNEL_STARTUP_FILE` to publish an ordinary JS module as `./startup`, and `UNKERNEL_STATE_FILE` to publish a compatible checkpoint as `./state`. Rsbuild emits the snapshot as a separate resource. Importing the startup module or discovering the service does not download the checkpoint. Restore uses the publisher's kernel build. External disks, mounts and devices must match the saved VM. This example puts the runtime in guest RAM and detaches its installation mount before saving.

## Run the Python and Node trial

From the repository root, with a built subtree kernel and Docker available, prepare ARM64 Linux runtimes. The host running the smoke test needs Node and Chromium. It does not need a local Python or Node installation for the **guest** services.

```sh
archives=$(mktemp -d)
docker run --rm --platform linux/arm64 -v "$PWD/demos/services:/src:ro" -v "$archives:/out" \
  node:26.13.1-bookworm sh /src/runtime-archives.sh
CHROME_CHANNEL=chrome npm run test:services -- "$archives"
```

The test builds each publisher, launches its service, sends one request, takes a checkpoint, and builds the remote with its saved state. Separate HTTP servers host the two remotes. The test executes a custom command, cold-starts the service and resumes it on Node from disk and HTTP, and on Chromium over HTTP. It checks the original process ID, random instance UUID and request counter. Each test VM is stopped. The generated builds and checkpoints are temporary, and the two runtime archives remain in the supplied directory for reuse.

## Request an iOS build from a guest

[The iOS demo](ios-build.mjs) sends a request from isolated Linux to the submitting Mac or to a separately approved Mac provider. The guest hashes the returned executable. [Setup and commands](../../docs/host-calls.md#try-the-ios-build)

## Run a Python service in a guest

[`guest-counter.py`](guest-counter.py) is an ordinary Python program that keeps a counter between calls. [`guest-counter.mjs`](guest-counter.mjs) opens a Span session on one provider, starts the program once in that guest and serves it as an application service with `createGuestServiceLoader` from `@fabric/application/guest-service`.

Use an enrolled native provider and a `python:3.12-alpine` image for its Linux architecture. Set `FABRIC_PYTHON_IMAGE` to use another image.

```sh
FABRIC_HOME=/path/to/enrolled/home node demos/services/guest-counter.mjs PROVIDER
```

The second `add` returns 12 because the same guest process kept the first total. The `count` loop stops after item 2, and the final `status` reports `items: 2`, so the guest produced no item that nobody pulled.

The program and the loader speak UTF-8 NDJSON on stdin and stdout, at most 64 KiB per line. The program sends `{"type":"ready","version":1}` first. A `call` request gets one `value`. A `start` request and each `next` request get one `item` or `end`, so the guest computes an item only when the caller pulls one. A `cancel` request gets `cancelled` after the program cleans up. Any request can end with `error`. The program writes diagnostics to stderr. The comment on `createGuestServiceLoader` in [`guest-service.ts`](../../packages/application/src/guest-service.ts) gives the exact fields.

The loader adds no network access and runs nothing on the host. The guest command runs in the session you opened, and you close that session. Closing the service stops the command. If a guest fails to acknowledge a cancellation within 30 seconds, Fabric stops that command and rejects its other calls. The surrounding session stays open.

## Run jobs on enrolled providers

The service remotes above load guest code and snapshots into the consumer's machine or browser. To run whole jobs on another host, enroll providers with `fabric up` and `fabric join`, then use `fabric run --preset fleet` or `fabric batch`. Membership discovers their current capabilities and capacity, and the scheduler places each job on one provider. [Fleet demo](../fleet/README.md) · [Enrollment and grants](../fabric/MEMBERSHIP.md)

For native commands in a provider-owned worktree, publish the workspace during enrollment and use `fabric shell`. Each owner approves the caller's workspace access. [Workspace setup](../fabric/workspace-shell.md)
