# Run Linux from a Node program

Fabric publishes its guest runtime as a Module Federation remote. A Node program loads the remote and boots a guest on its own machine. Use it when your own program, not a shell, decides what runs. Pick [Span](../span.md) when a command's processes should use a second machine.

The output below came from `node-alpha` on December 14, 2026, at Fabric `ab02611f`. That run kept T3 Code in its own work directory, shown here as `~/src/t3code`. You need Node.js 24.20 or newer and a [built checkout](../reference.md#build-from-source), or a project with the Fabric release tarballs installed. The remote's `machine` expose has `run`, `runNativeJob`, `boot` and snapshots, `span` has `openSpan` for a [span from a program](../../demos/span/README.md), and `filesystem` has `openFilesystem`.

## Run a command from Node

T3 Code is in `~/src/t3code`, and `pnpm-lock.yaml` is its lockfile. Save this as `lock.mjs` in the Fabric checkout root, where `@fabric/client` resolves. It hashes the lockfile in a Wasm guest and again in a native VM:

```js
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadNodeRemote } from "@fabric/client/node";
import { manifestUrl } from "@fabric/cli";

const dir = resolve(process.argv[2]);
const { run, runNativeJob } = await loadNodeRemote(manifestUrl(), "machine");

const wasm = await run("sha256sum", [], { input: await readFile(`${dir}/pnpm-lock.yaml`) });
console.log("wasm  ", wasm.exitCode, wasm.stdout.trim());

const native = await runNativeJob("sha256sum", ["/work/pnpm-lock.yaml"], {
  mounts: [{ host: dir, guest: "/work", readOnly: true }],
});
console.log("native", native.exitCode, native.stdout.toString().trim());
```

```sh
node lock.mjs ~/src/t3code
sha256sum ~/src/t3code/pnpm-lock.yaml
```

```text
wasm   0 0dd18d4fc63cf12998bb1e7a2a7001d451bb66880735ed64d281b151ff4c2b8d  -
native 0 0dd18d4fc63cf12998bb1e7a2a7001d451bb66880735ed64d281b151ff4c2b8d  /work/pnpm-lock.yaml
0dd18d4fc63cf12998bb1e7a2a7001d451bb66880735ed64d281b151ff4c2b8d  /home/you/src/t3code/pnpm-lock.yaml
```

Both guests and the host agree. `manifestUrl()` finds the remote in the installed package or the built checkout. `run()` stops its guest when the command ends.

## Run a native VM job

`runNativeJob()` boots a fresh native VM for one command and returns the exit status, stdout and stderr as bytes and a receipt. The program above passes a read-only host directory as `mounts` and the guest read it at `/work`. The same call takes `input`, `env`, `cwd`, `user`, `cpus`, `memoryMiB`, `timeoutMs`, `disks`, `root` and `workDiskMiB`. The guest writes outside its mounts to a [work disk](../reference.md#work-disks) that the call allocates on the host and removes, so the host needs the disk and tools in [Before you start](README.md#before-you-start).

`root` runs the job in your own filesystem, which `prepareRoot()` from `@fabric/guest/root-image` builds from a tar. [Native job options and root images](../reference.md#native-linux-images-and-jobs) has every option and a `prepareRoot()` example.

A host can run this job when `fabric doctor` prints a line such as `native-vm (native) ready via kvm. Image SHA-256 2ffb…0d3d.`

## Add Fabric to your own Module Federation host

A host that already uses `@module-federation/runtime` adds Fabric as one more remote and a plugin. Save this as `host.mjs`:

```js
import { readFile } from "node:fs/promises";
import { createInstance } from "@module-federation/runtime";
import { nodeRemotes } from "@fabric/client/node-remotes";

const host = createInstance({ name: "my_host", plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry: process.argv[2], type: "script" }] });
const { run } = await host.loadRemote("unkernel_remote/machine");
const result = await run("sha256sum", [], { input: await readFile(process.argv[3]) });
console.log(result.exitCode, result.stdout.trim());
```

The entry is the manifest of any server that serves the build's `node/` directory. `fabric open --no-browser` is one, and it printed `http://127.0.0.1:33023/?guest#session=TUzc…U0bw`. It listens on a new port each time, so replace `33023` with the port yours printed:

```sh
node host.mjs http://127.0.0.1:33023/node/mf-manifest.json ~/src/t3code/pnpm-lock.yaml
```

```text
0 0dd18d4fc63cf12998bb1e7a2a7001d451bb66880735ed64d281b151ff4c2b8d  -
```

A browser or Rsbuild consumer builds against the `web/` manifest instead. [Consumer demo](../../demos/consumer/README.md)

## Limits

- To run code from another machine's release, add the pinned-release gate `fabricRemotes()`. An enrolled provider publishes one with `--publish-release DIR`. [Verified releases](../../packages/client/README.md#verified-releases)
- A pinned release runs with the full authority of your Node process. Pinning chooses which code runs and does not limit what it does. Pin only publishers whose code you would run as yourself. Browser builds do none of these checks.

`run()` and `runNativeJob()` stop their guest when the command ends. Call `vm.stop()` in a `finally` block for a guest you start with `boot()`.

## Go further

- [Load modules that another provider publishes](../module-federation.md).
- [Keep state across calls with application services](application-services.md).
- [Add CPUs and restore snapshots](cpu-and-snapshots.md).
- [Publish services and startup snapshots](../../demos/services/README.md).
