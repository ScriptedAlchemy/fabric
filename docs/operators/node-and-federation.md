# Run Linux from a Node program

Fabric publishes its guest runtime as a Module Federation remote. A Node program loads the remote and boots a guest on its own machine. Use it when your own program, not a shell, decides what runs. Pick [Span](../span.md) when a command's processes should use a second machine.

The output below came from `node-alpha` on December 14, 2026, at Fabric `ab02611f`. That run kept T3 Code in its own work directory, shown here as `~/src/t3code`. You need Node.js 24.20 or newer and a [built checkout](../reference.md#build-from-source), or a project with a [Fabric canary](../reference.md#install-fabric) installed. The remote's `machine` expose has `run`, `runNativeJob`, `boot` and snapshots, `span` has `openSpan` for a [span from a program](../../demos/span/README.md), and `filesystem` has `openFilesystem`.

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

`runNativeJob()` boots a fresh native VM for one command and returns the exit status, stdout and stderr as bytes, and a receipt. The example mounts a read-only host directory at `/work`. The call also accepts `input`, `env`, `cwd`, `user`, `cpus`, `memoryMiB`, `timeoutMs`, `disks`, `root` and `workDiskMiB`.

The guest writes outside mounts to a [work disk](../reference.md#work-disks). The call allocates and removes that disk on the host, so the host needs the storage and tools in [Before you start](README.md#before-you-start).

`root` runs the job in your own filesystem, which `prepareRoot()` from `@fabric/guest/root-image` builds from a tar. [Native job options and root images](../reference.md#native-linux-images-and-jobs) has every option and a `prepareRoot()` example.

A host can run this job when `fabric doctor` prints a line such as `native-vm (native) ready via kvm. Image SHA-256 2ffb…0d3d.`

## Import a pinned application into a Span session

Use `createFabric` from `@fabric/cli/sdk` with the contract and release pin supplied by your publisher. Native Span guests run `linux/arm64` or `linux/amd64`. The image must have Node.js 24.20 or newer on its `PATH`. This example uses a local sealed release directory containing `artifact-manifest.json`, `mf-manifest.json`, and the files named by the seal.

```ts
import { createFabric } from "@fabric/cli/sdk";
import { CI, pin } from "./ci-contract.js";

await using fabric = createFabric({
  releases: {
    pins: [pin],
    directories: { [pin.artifactManifest]: "./dist/ci-release" },
  },
});
await using span = await fabric.session({
  resources: "available",
  image: "node:26.13.1-bookworm-slim",
});
const ci = await span.import(CI, { release: pin.artifactManifest });
```

Each pin has a publisher ID and the SHA-256 digest of its artifact manifest, in the form `{ publisher, artifactManifest }`. Relative directory paths resolve against `createFabric({ project })`, which defaults to the caller's working directory. Omit a digest's directory entry to fetch its pinned bytes from a ready enrolled provider that publishes it with `--publish-release DIR`. Fabric checks the pin and staged files before the guest adopts the release through its verified loader.

`resources: "available"` uses the same per-provider native guest admission as `fabric span --max-resources`. For a prepared filesystem, pass `root: "/path/to/root.tar"` and `platform: "linux/arm64"` in place of `image`. Use `providers` to require specific members and `origin` to choose where the resident Node host starts. Without either, the host starts on the submitting machine’s own provider when it is a member, because that provider exports the session workspace. Otherwise it starts on the first member by name. The session creates an empty writable directory shared by its members. The guest path is available as `span.workspace` and as `resources.workspace` in the capability's `open()` context. The directory is the default working directory for commands in an available-resources session. The session removes it after the members stop. A new session gets a fresh directory. Use an explicit mount for files you need to retain.

Pass `platform: "linux/amd64"` for checks that must run on x86-64, such as a build that ships an x86-64 binary. Fabric picks the eligible x86-64 providers, so the caller names no machine. The guests run natively and Fabric never emulates the other architecture. If no ready provider can run the platform, the session is refused. All members of a session run one instruction set, so a session cannot combine ARM64 and x86-64 machines. The resident application sees `process.arch` as `x64`. An available-resources member on x86-64 gets at most 64 vCPUs, the most its guest kernel brings online.

An available-resources session gives each member its own Linux guest and places processes between them at `exec`. Guests [do not share memory](../span.md#what-span-does-not-do). Use this for ordinary work.

`memory: "coherent"` is experimental. It opens one Linux guest across two hosts, for a single process that needs more memory than one machine has. Sharing data between the hosts is slow, and a guest on an earlier setup often hung at startup for a reason nobody has found. Fabric never chooses it for you:

```js
await using span = await fabric.session({ memory: "coherent" });
```

A coherent session is one Linux guest with one kernel. It promises:

- Threads of one process can run on different hosts and share writable memory, atomics and futexes. Memory follows the ARM64 memory model.
- `run()`, `import()`, cancellation and `close()` work as in any session, and every CPU and process is in the one guest.
- Losing a host ends the guest. The running command, later commands and `close()` report the loss. Fabric replays nothing.
- The session is refused when this home has no backend that provides coherent memory. Fabric never opens separate guests in its place.

The option states a requirement, so it cannot be combined with `providers`, `origin`, `cpus`, `memoryMiB`, `resources`, `backend`, `image`, `root` or `platform`. Fabric mounts and direct networking are not supported yet. Files live in guest RAM and disappear with the session. Today an operator prepares two ARM64 Linux hosts and names them in `coherent.json`. [Set up the coherent backend](../../native/coherent/README.md#open-an-sdk-session)

A page that two hosts write in turn crosses the network on every turn. Keep each thread's data on the host that uses it.

The first import that passes release checks starts the guest Node host. Later imports create their own typed service instances in that same process. Call the contract's unary methods with `await` and its streaming methods with `for await`. Both accept `{ signal }` as a second argument. Instance creation, calls and pending stream pulls have no default time limit, so pass a signal to bound them. One message carries at most 1 MiB of JSON, and each string in it at most 65,536 characters. The guest host itself must start within 30 seconds. If it does not start, a later import can try again. If it exits after starting, open a new session. An import accepts `signal` and JSON `configuration` alongside `release`. Calling `ci.close()` ends that instance. Closing the session disposes its instances and stops the guest host and Span members. The application has 30 seconds to finish its cleanup. If it does not, for example because a call blocks the event loop, Fabric kills the host, ends the session and resolves `close()` with a report whose `error` says so. `close()` rejects when the application reports that its cleanup failed. Repeated calls give the same outcome.

Build the release as a Node Module Federation remote with the container name `RELEASE_NAME_PLACEHOLDER` from `@fabric/client/release/bytes`. Export `descriptor` and `open` from the remote expose with `expose(CI, factory)` from `@fabric/application/expose`. Bundle JS dependencies into the sealed output. A verified release can require Node built-ins and load its own verified chunks. Seal the output with `sealRelease` from `@fabric/client/release/seal`, map the contract ID and version to its expose, and distribute the resulting digest and publisher ID with the contract. Import only the contract and pin on the caller. [Build and seal a release](../module-federation.md#how-a-release-gets-from-a-publisher-to-a-consumer) · [Example Node release build](../../demos/application/rsbuild.config.mjs)

### Session workspace storage

Fabric serves `span.workspace` to each member over 9P from the submitting host. The files live under `FABRIC_HOME/staging/span` unless you [place Span scratch on a data volume](../span.md#put-shared-files-on-a-data-volume). Native guests keep their private work disks and cached root images in separate locations.

The volume rarely limits small writes. A program that writes 4 KiB at a time waits for the export owner after each write, so the network round trip sets its speed. On December 21, 2026 a TraceDecay session started on a MacBook on Wi-Fi while a Mac Studio exported the workspace. `git fetch` wrote its pack in 4 KiB steps at about 0.55 MiB/s. The ping between the two averaged 4.6 ms.

A native guest on the busy Mac Studio reproduced that rate with `dd` when each export operation was delayed by 5 ms. One run per row, with the export on the external volume:

| Added delay | 4 KiB writes | 1 MiB writes |
| --- | --- | --- |
| None | 7.58 MiB/s | 178 MiB/s |
| 5 ms | 0.60 MiB/s | 9.33 MiB/s |

The delay in that table is simulated on one machine.

Small writes are only part of the cost. Linux asks the export owner about each directory on a path at every lookup, so programs that touch many small files wait far longer than their bytes suggest. A complete fetch of the same repository (544 MiB, 436,758 objects, 3,098 branches) ran once each way in one session that started on the exporting Mac Studio:

| Command | Time | Branches stored as |
| --- | --- | --- |
| `git fetch` of every branch into an empty repository | 570 s | 3,098 files |
| `git clone --no-checkout` | 225 s | One `packed-refs` file |

The pack stopped growing after about 110 seconds. Git then resolved deltas until about 200 seconds and spent the last 360 creating one file per branch, with about 28 file calls for each. The host was busy, and the same fetch took 33 seconds on its own disk. From a member on Wi-Fi every one of those calls also waits for the network, so a fetch can look stalled for many minutes after its pack is complete.

- Use `git clone` for the first copy of a repository with many branches, or fetch only the branches you need.
- Git refuses a repository whose files belong to another user, and guests see workspace files as owned by the exporter's user. Set `safe.directory` for repositories you create in the workspace.
- Leave `origin` unset, or name the submitting machine’s provider, so a fetch into `span.workspace` stays beside the export.
- When the origin must be another machine, fetch into a directory under `/span-local` and copy the finished pack or bundle into `span.workspace` with large writes. Processes that name `/span-local` paths stay on that member. [Span storage and lifetime](../span.md#files)
- Keep shared storage for files that members exchange.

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
- A pin selects the release. Its code runs with the full authority of your Node process. Pin only publishers whose code you would run as yourself. Browser builds do not perform these checks.

`run()` and `runNativeJob()` stop their guest when the command ends. Call `vm.stop()` in a `finally` block for a guest you start with `boot()`.

## Go further

- [Load modules that another provider publishes](../module-federation.md).
- [Keep state across calls with application services](application-services.md).
- [Add CPUs and restore snapshots](cpu-and-snapshots.md).
- [Publish services and startup snapshots](../../demos/services/README.md).
