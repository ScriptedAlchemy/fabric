# Read Fabric status from a Node host

Run `fabric dashboard` and open the printed URL to see machine capacity, jobs, logs and local storage. The CPU offer counts schedulable cores. Host CPU shows the share of busy CPU time across the whole machine between provider samples, including processes outside Fabric. Keep the URL private. It includes the token for this dashboard session. Stop the dashboard with Ctrl+C.

The machine list follows `fabric status`, including providers selected in `fleets.json`. A machine enrolled in several homes shows once, with every enrollment name and its largest offer. Setting `FABRIC_HOME` limits the view to that home. Job history, logs and storage come from the home that started the dashboard. A reserved slot can belong to another submitter. Search for a mode such as `fleet` or `span` to narrow the job list. A Span job can finish on one provider. Its participation count shows how many providers ran processes. A job’s request sizes its guest. The guest reports the vCPUs and memory it can see after boot.

The dashboard’s Node process loads the read-only Module Federation expose `./control`. The browser requests views from that process over loopback. The web remote omits `./control`. You can use the same expose in your own trusted Node host without starting a guest or the dashboard server.

## See jobs submitted elsewhere

On the machine that submits the jobs, add `--activity-viewer PROVIDER_ID` to its existing `fabric up` or `fabric join` options. Use the full ID of the machine running your dashboard from `fabric ls`. Repeat the flag for each viewer. For CI, enable this on the runner's submitting home. Keep the submitting provider’s enrollment files outside the CI guest.

In the dashboard, select **Show peer jobs** under **Other submitters**. Each source checks the viewer's enrolled TLS identity and current guest-job grant. A viewer sees an active job's ID, state, age and up to eight provider IDs. The summary includes the newest 64 active jobs and the total count. A workspace job names its machine after the provider accepts it. Commands, credentials, logs and paths stay on the submitting machine.

A disconnected source loses its live rows. Remove a viewer from the provider's startup options and restart the provider to stop sharing. Revoking the viewer's membership also ends access.

## Load the control module

With the Fabric packages [installed](reference.md#install-fabric) or the checkout built, save this as `status.mjs` in your Node project. Run it with `node status.mjs "$HOME/.fabric"`, replacing the argument with the absolute path to your Fabric home if you use another directory.

```js
import { manifestUrl } from "@fabric/cli";
import { loadNodeRemote } from "@fabric/client/node";

const home = process.argv[2];
if (!home) throw new Error("Pass the absolute path to your Fabric home.");
const remote = await loadNodeRemote(manifestUrl(), "control");
if (!remote?.openControl) throw new Error("Choose a Fabric release with the control expose.");
const control = remote.openControl({ home });

const [fleet, jobs, disk] = await Promise.all([
  control.status(), control.jobs(), control.storage(),
]);
if (fleet.name === null) console.log(fleet.message);
else console.table(fleet.machines);
console.table(jobs.map(({ id, program, state, placement }) => ({ id, program, state, placement })));
console.log("Local Fabric storage (bytes)", disk.total);

const latest = jobs[0];
if (latest) {
  const job = await control.inspect(latest.id);
  const bytes = await control.logs(job.id);
  console.log(job.state, bytes.length, job.clipped ? "bytes retained (clipped)" : "bytes retained");
}
```

`openControl` binds the supplied path without consulting `FABRIC_HOME`. It opens no persistent connection and needs no close call. Refresh by calling the methods again. Each call reads independently, so a running job can finish or an old job can expire between reads.

## Where the data comes from

| Method | Source and result |
| --- | --- |
| `status()` | Live backends, CPU, RAM, slots, workspaces and direct-networking approval (`directNetworking: true`, when the provider was started with `--allow-guest-network`) for each ready machine, or a reason for an unreachable machine. If the local provider is stopped, the result has `name: null`, an empty machine list and a message. |
| `activity()` | Fresh, authorized summaries of work in progress on other submitting homes. A source can decline sharing or be unavailable. |
| `jobs()` | The submitter’s local `jobs.sqlite`, newest first. A missing database yields an empty list. Jobs submitted from another home stay there, even if they ran on this provider. |
| `inspect(id)` | The retained job, including placement, reason and any recorded receipt. Both job lookups accept a full ID or unique prefix and reject missing or ambiguous matches. |
| `logs(id)` | A Node `Buffer` of combined stdout and stderr, capped at the first 1 MiB. Check `job.clipped` before treating the output as complete. |
| `storage()` | Allocated bytes by entry in the local home, available filesystem space when known, cached images and the host process’s cache policy. |

Both `status()` and `activity()` need a running provider. Each reads the enrollment from the local provider’s `control.sock` in the chosen home. The CLI discovery client uses pinned TLS to ask the authority for members and discovery grants, then reads each provider’s offer. Capacity is a snapshot and can change before admission.

History and storage work offline. Reads never create a job database, save a stale job diagnosis, cancel work or evict images. Use the [SDK](sdk.md) for submissions and cancellation.

## How Federation loads the code

`manifestUrl()` locates `dist/node/mf-manifest.json` in a default checkout or `remote/node/mf-manifest.json` inside the installed CLI. To distribute code separately, pass a trusted URL such as `new URL("https://fabric.example/releases/v1/node/mf-manifest.json")` in its place. Changing the manifest selects **code**. The `home` argument selects the **local data**.

The default container is `unkernel_remote`. The manifest identifies the CommonJS entry `remoteEntry.js` and the chunks for each expose. `loadNodeRemote` registers the manifest with the Module Federation runtime and uses `nodeRemotes()` to resolve files beside it on disk or over HTTP. The container shares `unkernel` as an exact-version singleton with a bundled fallback. No Fabric home, database, provider connection or credentials enter the share scope.

For TypeScript, extract the Node manifest’s `metaData.types.zip` (`@mf-types.zip`) into `@mf-types/unkernel_remote/` and map `"unkernel_remote/*"` to `["./@mf-types/unkernel_remote/*"]` in `compilerOptions.paths`. Use the declarations from the same build as the code. Replace the loader call above with the typed form below, or import `openControl` from `"unkernel_remote/control"` in a [configured Federation host](reference.md#the-library).

```ts
const remote = await loadNodeRemote<typeof import("unkernel_remote/control")>(
  manifestUrl(), "control",
);
```

**Trust the publisher as you would local application code.** The ordinary loader runs downloaded JavaScript with the Node process’s permissions. The published control module sends no home path, enrollment, job output or storage data to the asset server. Discovery credentials go only to the pinned membership endpoints. The returned views omit enrollment credentials and private keys. Workloads can print sensitive data, and diagnostics can include local paths. Keep the home and manifest under host control and redact output before displaying it to anyone else.

## How the pieces coordinate

1. The CLI resolves the installed or checkout manifest. A local Wasm run loads `./machine` and the matching kernel. The loader shares concurrent requests for the same expose in one runtime. A cancelled caller can leave while another finishes loading.
2. The SDK's `session()` loads `./span`. Its implementation verifies the agent and helper digests beside the remote, selects enrolled providers, and opens a guest on each. Repeated calls on that handle reuse the booted guests.
3. Membership supplies identities and grants. The scheduler uses current offers and explicit placement constraints. In a Span the caller decides which eligible processes to place, and providers exchange their streams over direct authenticated links. The caller retains root I/O and the outcome.
4. The dashboard loads `./control` to read live offers and the caller's local records. A different Node host can reuse that module without the dashboard UI. A browser can load the web machine and filesystem remotes without receiving enrollment credentials.

## Load a release by provider name

[Use code another machine publishes](module-federation.md) walks through the whole flow from a sealed release to a consumer, with demos you can run on one computer. [Pair a machine](setup.md#find-a-machine-on-the-lan) first. A provider publishes a sealed directory with `fabric up --publish-release DIR` or `fabric join --publish-release DIR`. Look up its name or full ID in `(await control.status()).machines` or `fabric status --json`. LAN announcements supply address hints only. The seed controls enrollment, grants and revocation.

Obtain the publisher ID and SHA-256 of `artifact-manifest.json` through a trusted channel. A provider can serve another publisher’s code. Its TLS identity proves which machine answered. The digest pins the code that may run in your Node process.

Pass your Fabric home, a private cache directory, the trusted publisher ID and the digest as arguments to this Node script. In this example the pinned release declares `fabric.run` at version 1 and maps it to `./run`.

```js
import { createInstance } from "@module-federation/runtime";
import { fabricRemotes } from "@fabric/client";
import { loadFrom } from "@fabric/cli/sdk";

const [home, cache, publisher, digest] = process.argv.slice(2);
const gate = fabricRemotes({ cache, pins: [{ publisher, artifactManifest: digest }] });
const host = createInstance({ name: "build_host", remotes: [], plugins: [gate] });
const run = await loadFrom("beta", "run", {
  home, host, gate, digest, capability: "fabric.run", contractVersion: 1,
  signal: AbortSignal.timeout(30_000),
});
console.log(run?.descriptor);
```

Reuse the host and gate across calls. Each `loadFrom` resolves current membership in `home` (defaulting to the local Fabric home) and fetches the specified release over a pinned peer session. Use the expose name without `./`, as with `loadNodeRemote`. A supplied capability must map to that expose. For a plain expose, omit `capability` and `contractVersion`. Use `adoptFrom(gate, "beta", digest, { home })` directly when you want to register a release before loading several exposes or calling `gate.open`.

If a name is missing or ambiguous, check `fabric status --json` and retry with the full provider ID. An unreachable member keeps the name it enrolled under. Its lookup error includes the reason reported by `control.status()`. Aborting the signal rejects with the caller’s reason. It stops waiting for discovery or module loading and signals the transfer. Code already running may finish.

The gate verifies the publisher, manifest digest, contracts and executable files before loading code. A different release needs a new trusted pin. A pinned module runs with your Node process’s permissions. See [verified release boundaries](../packages/client/README.md#verified-releases).

## Load a capability through the SDK

Get the publisher ID and artifact manifest SHA-256 through a trusted channel. Add them to the pins when you create the SDK client. Each pin authorizes a specific release to run with your Node process’s permissions.

```js
import { createFabric } from "@fabric/cli/sdk";

const [home, publisher, artifactManifest] = process.argv.slice(2);
await using fabric = createFabric({ home, releases: { pins: [{ publisher, artifactManifest }] } });

console.table(await fabric.capabilities.list());
const { module: run, origin } = await fabric.capabilities.load("fabric.run", 1, {
  signal: AbortSignal.timeout(30_000),
});
console.log(origin.providerName, origin.artifactManifest, run.descriptor);
```

`fabric.capabilities.list()` lists the capability advertisements of ready providers that match your pins. An advertisement names a capability, its contract version and expose, and the provider and release that offer it. The SDK verifies the release when you load it.


The SDK selects an exact contract version. It uses the order of your pins, then provider ID to break ties. Pass `{ from: "beta" }` to restrict the search to one provider by name or full ID. Each load checks current membership and advertisements before reusing a previously loaded module. A failure during adoption or module loading rejects the call.

The SDK stores verified files in `release-cache` inside your Fabric home by default. Set `releases.cache` to use a different private directory. Closing the client cancels pending capability calls. JavaScript already running can finish.
