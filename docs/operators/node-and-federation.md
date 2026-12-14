# Use Fabric from Node and Module Federation

Fabric publishes its guest runtime as a Module Federation remote. A Node program loads the remote and boots guests on its own machine. A web or Node app with its own Module Federation runtime adds Fabric as one more remote.

| Import | Gives you |
| --- | --- |
| `unkernel_remote/machine` | `run`, `boot`, `runNativeJob`, `probeNativeJob`, snapshots and CPU bring-up |
| `unkernel_remote/span` | `openSpan` for a [span from a program](../../demos/span/README.md) |
| `unkernel_remote/filesystem` | `openFilesystem` for a mounted directory |

## What you need

- Node.js 24.20 or newer.
- A [built checkout](README.md#before-you-start), or a project with the Fabric release tarballs installed.

## Run a command from Node

From the checkout root, load the built manifest and boot one guest:

```sh
node demos/fabric/import-machine.mjs dist/node/mf-manifest.json
```

It prints the local capabilities as JSON, then `Booted Linux aarch64 from …`, and stops the guest.

In a project where you installed Fabric, save this as `run.mjs`:

```js
import { loadNodeRemote } from "@fabric/client/node";
import { manifestUrl } from "@fabric/cli";

const { run } = await loadNodeRemote(manifestUrl(), "machine");
const result = await run("uname", ["-sm"], { cpus: 1, memoryMiB: 256 });
console.log(result.exitCode, result.stdout.trim());
```

```sh
node run.mjs
```

It prints `0 Linux aarch64`. `manifestUrl()` finds the remote in the installed package or the built checkout.

## Run a native VM job

`runNativeJob()` boots a fresh native VM for one command and returns its status, its stdout and stderr as bytes and a receipt. Save this as `native.mjs` in the checkout root:

```js
import { loadNodeRemote } from "@fabric/client/node";

const machine = await loadNodeRemote(new URL("./dist/node/mf-manifest.json", import.meta.url), "machine");
const availability = await machine.probeNativeJob();
if (!availability.available) throw new Error(availability.reason);

const result = await machine.runNativeJob("sh", ["-c", "printf out; printf err >&2; exit 7"]);
console.log(result.exitCode, result.stdout.toString(), result.stderr.toString());
```

`node native.mjs` prints `7 out err`. On a host without a native VM, it throws with the reason.

- Options include `input`, `env`, `cwd`, `user`, `cpus`, `memoryMiB`, `timeoutMs`, `mounts`, `disks`, `root` and `workDiskMiB`.
- The guest writes to a [work disk](../reference.md#work-disks) that the call allocates on the host and removes.
- `prepareRoot()` from `@fabric/guest/root-image` turns an uncompressed tar into the `root` value.
- [Native job options and root images](../reference.md#native-linux-images-and-jobs) lists every option and its default.

## Add Fabric to your own Module Federation host

The consumer demo builds a Node app and a web page that both import `unkernel_remote/machine` over HTTP.

1. In one host terminal, run `fabric open --no-browser` and note the origin of the printed URL, such as `http://127.0.0.1:41235`.
2. In another terminal, in `demos/consumer`, build against that origin and run both targets:

   ```sh
   UNKERNEL_REMOTE_ORIGIN=http://127.0.0.1:41235 npm run build
   npm start
   npm run preview
   ```

3. Open the preview URL that Rsbuild prints.

Both targets report `aarch64` and two online CPUs. The build downloads the remote's type declarations into `@mf-types/` and type-checks the browser entry. `npm run test:consumer` from the checkout root runs the same check in Node and Chromium. [Consumer demo](../../demos/consumer/README.md)

## Run code from another machine's release

`fabricRemotes({ cache, pins })` runs a release only when the SHA-256 of its artifact manifest matches a pin you supply and every file matches that manifest. An enrolled provider publishes a sealed release with `fabric up --publish-release DIR` or `fabric join --publish-release DIR`.

> [!WARNING]
> A pinned release runs with the full authority of your Node process. Pinning decides which code runs. It does not limit what that code does. Pin only publishers whose code you would run as yourself. Browser builds do none of these checks.

[What pinning checks](../../packages/client/README.md#verified-releases)

## Publish services and startup snapshots

A publisher can add a startup module or a saved guest as separate exposes. A consumer then resumes a running service in its own guest. [Python and Node services](../../demos/services/README.md) · [Omarchy desktop guest](../../demos/omarchy/README.md)

## Stop and clean up

Call `vm.stop()` in a `finally` block for a guest you boot with `boot()`. `run()` and `runNativeJob()` stop their guest when the command ends. Stop `fabric open` with Ctrl-C.

## Go further

- [Keep state across calls with application services](application-services.md).
- [Add CPUs and restore snapshots](cpu-and-snapshots.md).
- [Client package notes](../../packages/client/README.md).
