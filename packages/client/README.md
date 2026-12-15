# `@fabric/client`

Enrolled fleet scheduling, workspace and filesystem clients, verified releases, and remote loading. The repository [README](../../README.md) covers the package as a whole.

## Run jobs on enrolled providers

`EnrolledProviderPool` takes a `ProviderRegistry`, a membership client, and the caller's identity key when jobs mount file exports. `pool.schedule(jobs, { signal, deadlineMs, onEvent })` validates typed guest jobs before dispatch, reserves advertised CPU, RAM and slots, and returns results in input order. Each job runs on one provider. Its `where` selects any eligible member or pins one provider. The queue deadline limits waiting for admission; a submitted job's own deadline is enforced by its provider.

A provider can lose capacity between discovery and submission. The pool refreshes membership and offers while waiting, and retries a confirmed admission refusal. It never replays a job whose submission is uncertain or whose accepted run disconnects: those outcomes are `unknown` and `lost`. Jobs that cannot be admitted within the queue deadline return `queued` with placement diagnostics. A batch signal requests cancellation of active runs. See the [fleet demo](../../demos/fleet/README.md) for the CLI journey and the [pool implementation](src/provider-pool.ts) for the library contract.

## Workspace processes

`discoveredWorkspace` from `@fabric/client/discovered-workspace` takes the provider registry, the membership client and the caller's identity, which is its `id`, `key` and `cert`. Its `run(cwd, command, args, { signal, onEvent })` resolves the unique workspace owner, obtains a current workspace grant, and submits on a peer session pinned to that provider's TLS identity. The destination must have approved the caller for workspace commands. The installed `fabric shell` uses this adapter.

`PeerJobClient` from `@fabric/client/peer-jobs` is the lower-level client. It holds the caller's TLS identity, and the grant it submits must belong to that identity. `runWorkspace(target, grant, processJob, { signal, onEvent })` and `runGuest(...)` check acceptance, the output records and the terminal receipt. Output events carry the bytes as `data`. Each call submits once; an uncertain or lost run is not retried. [Workspace setup and stream behavior](../../demos/fabric/workspace-shell.md)

To stream input, submit a guest with `stdin: true` and receive its writer in `onStdin`. Await each `write(bytes)` before writing again, and call `end()` to send EOF. An asynchronous `onEvent` can wait for the consumer before acknowledging an output batch.

## Load local guests and mount files

`loadNodeRemote(manifest, "machine")` loads a local guest runtime through Module Federation from disk or HTTP. The standard runtime plugin `nodeRemotes()` supports the same manifests in an existing host. These guest APIs run on the consumer's own machine. [Consumer example](../../demos/consumer/node.mjs)

`openFilesystem(url, { token })` exposes the filesystem client a guest can mount. Enrolled fleet jobs obtain scoped mount grants through the pool; a dedicated filesystem server also supports a private token for Node and browser guests. [Filesystem setup](../../demos/fabric/workspace-shell.md#share-files-with-browser-and-node-guests)

### Use a browser guest from Effect

For a workflow that owns a guest across several commands, import the scoped adapter. The manifest must come from a source you trust. Each run of this program boots one guest and stops it when the scope closes, including after a command failure or interruption.

```ts
import * as Effect from "effect/Effect";
import { browserMachine } from "@fabric/client/browser";

const identify = Effect.scoped(Effect.gen(function* () {
  const guest = yield* browserMachine(new URL("/web/mf-manifest.json", location.href), { cpus: 1 });
  return yield* Effect.tryPromise({
    try: signal => guest.exec("uname", ["-sm"], { signal }),
    catch: error => error,
  });
}));

const result = await Effect.runPromise(identify);
console.log(result.stdout.trim()); // Linux aarch64
```

## Verified releases

`fabricRemotes({ cache, pins })` is a Module Federation runtime plugin for a Node host. It runs code from another machine's release only after verifying the bytes against a pin the caller supplies.

An enrolled provider publishes a sealed directory with `fabric up --publish-release DIR` or `fabric join --publish-release DIR`. Each current member can read the files listed in that release's artifact manifest. In an application host module, pass `peerRelease(sessions, target, digest)` from `@fabric/client/release/peer` to `gate.adopt(source, { capability, contractVersion })`. The source uses the provider's pinned peer session. File reads use the bulk class when the session has a RoCEv2 lane. The TLS carrier uses the same release and file identities.

- A pin names a publisher and the sha256 digest of the release's `artifact-manifest.json`. `adopt(directory)` refuses a release whose manifest digest is not pinned. It also refuses a release whose files do not match the manifest, whose capabilities do not declare the contract version the consumer speaks, or whose federation chunks, shared-module chunks included, are not all listed in the manifest. No release code runs before these checks pass.
- Adoption copies the release's executable files into `cache/<digest>/`. Each file is written under a temporary name and linked into place, so concurrent adopters agree and a crash leaves no partial file. The cache must be a directory only its owner can use. Every directory above it must be owned by the current user or root, and one that others can write needs the sticky bit.
- The container entry is run from the verified bytes. It can require Node built-in modules and nothing else. Every chunk the container's own runtime loads later comes through a plugin on that runtime that serves it from the verified cache. That includes lazy chunks and shared-module chunks. A remote the release itself names is refused. A file that is missing or changed is refused with `ReleaseRefused`: nothing is fetched from the network, and unverified bytes are never evaluated.
- Each release container gets its own share scope, so it uses its own shared modules and never another provider's.
- A consumer speaks one contract version per capability: the one named in `fabricRemotes({ contracts: { [capability]: version } })`, or 1. An `open()` or `submit()` request may name its `contractVersion`; one that differs from the consumer's named version is refused. The manifest and the loaded descriptor must both declare that version, or the open is refused with `unsupported-contract`, and the opened capability receives it as `contractVersion`.
- The gate acts only on releases it adopted. Other remotes on the same host load as they would without it.

### What this does not do

- **No publisher signatures.** The publisher in a pin is compared with the `publisher` field of the release's own artifact manifest. Anyone can write that field, so it adds nothing on its own. The digest is the real pin.
- **No browser path.** Web builds load remotes with the ordinary Module Federation runtime and go through none of these checks. A release loaded in a browser is unverified.
- **Explicit release selection.** The gate requires a pin. The [SDK’s `adoptFrom`](../../docs/federated-control.md#load-a-release-by-provider-name) locates an enrolled publisher by name or ID and fetches the specified release. LAN announcements never select code to load.
- **No sandbox.** A pinned release runs with the full authority of the Node process. Pinning decides which code runs. It does not limit what that code can do. The guarantee covers the loading Fabric does for a release (its entry, its chunks and its shared modules all come from verified bytes or are refused). It does not hold against the release itself: pinned code can switch off its own container's fetch hook, or call `fetch` and `eval` directly, and then run bytes nobody verified. Pin only publishers whose code you would run as yourself.

