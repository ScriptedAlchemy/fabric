# Use code another machine publishes

Fabric uses Module Federation in two ways. Fabric's own guest runtime is a Module Federation remote that the CLI and your programs load. A provider can also publish a sealed release, and an enrolled Node program can load one of its modules by name when it needs it. Install the Fabric packages once. Your program can fetch an approved release on demand without installing a package for each tool.

To publish a command without writing a build, use a [task](remote-tasks.md). This page covers published releases first. You need Node.js 24.20 or newer and a [built checkout](reference.md#build-from-source), or the [Fabric release tarballs](reference.md#install-fabric) installed in your project.

## Pick and run affected tests with a published policy

A repository can publish the function that maps changed files to tests. Developers and agents can use the same approved version without bundling it into their own tools. Run the demo from the root of a built checkout.

```sh
node demos/consumer/checks.mjs
```

Only `fleet-2` publishes the policy. The [consumer](../demos/consumer/checks.mjs) downloads it and calls `select(changedPaths)` in its own Node process. For a change to one script it runs one check. For a shared change it runs both in separate Linux guests. Each guest receives its script over stdin, with no checkout mounted.

The demo runs on one computer. See [the output and how to publish your own checks on two machines](operators/federated-checks.md).

## Keep state locally or on a provider

Use the counter demo to compare two ways to run the same code. Start in the root of a built checkout.

```sh
node demos/consumer/peer.mjs
```

The demo starts two enrolled providers in a temporary Fabric home and removes the home on exit. Provider `fleet-2` joins with `--publish-release` and `--application-host`. The consumer [generates bindings](sdk.md#generate-typed-names-and-tasks) from the sealed descriptor, loads the counter into its own process and creates a separate service on `fleet-2`.

```text
Advertised by fleet-2 demo.counter, demo.summary
Consumer hook resolved team/counter to ./counter
Loaded from fleet-2 and ran in the consumer. Local count 3
Second connection to fleet-2 read 7. Local count stayed at 3.
The service still held 7 after the reader left. Trace: requested read on fleet-2, settled read on fleet-2.
Closing the owner's session ended visits on fleet-2.
```

The local count is 3 because the loaded module ran in the consumer and kept its state there. The service on `fleet-2` holds 7, and a second connection reads that same 7. Both providers run on one machine, so the demo shows the flow with no network between machines. [The demo source](../demos/consumer/peer.mjs)

## How a release gets from a publisher to a consumer

1. The publisher builds a Module Federation remote and seals the output directory with `sealRelease(dir, { publisher, capabilities, kernels })` from `@fabric/client/release/seal`. The call writes `artifact-manifest.json` and returns its SHA-256 digest. Each entry in `capabilities` maps a capability name and contract version to an expose. The demo helper `buildApplicationRelease` in [`demos/application/release.mjs`](../demos/application/release.mjs) runs Rsbuild and then `sealRelease`. That helper is part of the demo and not a package export.
2. A provider serves the sealed directory with `fabric up --publish-release DIR` or `fabric join --publish-release DIR`. Every current member can read the files that the artifact manifest lists.
3. The consumer receives the publisher ID and the manifest digest through a channel it trusts and adds them as a pin. Fabric does not distribute pins.
4. The consumer lists what ready providers advertise for its pins with `fabric.capabilities.list()` from `@fabric/cli/sdk`.
5. The consumer loads a module. Fabric fetches the release over a pinned peer session. It checks the manifest against the trusted digest and verifies executable files before loading the module. It verifies other assets as it reads them.

The SDK discovers providers during each load. To see the available capabilities first, call `list()`. Supply the publisher and digest as arguments to this example with an enrolled provider that serves the counter release.

```js
import { createFabric } from "@fabric/cli/sdk";

const [publisher, artifactManifest] = process.argv.slice(2);
await using fabric = createFabric({ releases: { pins: [{ publisher, artifactManifest }] } });
console.table(await fabric.capabilities.list());
const { module, origin } = await fabric.capabilities.load("demo.counter", 1);
console.log(origin.providerName, module.descriptor);
```

`capabilities.load` picks a provider by the order of your pins and then by provider ID. Pass `{ from: "fleet-2" }` to choose one provider by name or ID. [Capability loading in detail](federated-control.md#load-a-capability-through-the-sdk)

## Use your own Module Federation host

Use the lower-level calls when your program already has a Module Federation runtime or wants its own runtime plugins. Here `cache` is a private directory and `digest` is the trusted artifact manifest hash.

```js
import { createInstance } from "@module-federation/runtime";
import { fabricRemotes } from "@fabric/client";
import { adoptFrom } from "@fabric/cli/sdk";

const gate = fabricRemotes({ pins: [{ publisher, artifactManifest: digest }], cache });
const host = createInstance({ name: "counter_consumer", remotes: [], plugins: [gate] });
const release = await adoptFrom(gate, "fleet-2", digest, { capability: "demo.counter", contractVersion: 1 });
const counter = await host.loadRemote(`${release.name}/counter`);
```

`fabricRemotes()` is a runtime plugin that verifies the publisher, the manifest digest, the contract versions and each executable file. It serves every later chunk of the release from the verified cache, and it refuses a release that is not pinned. `adoptFrom()` finds the provider in your current membership and fetches the release. `loadFrom()` does `adoptFrom()` and `host.loadRemote()` in one call. Reuse one host and one gate across loads. [Verified releases](../packages/client/README.md#verified-releases)

## Add your own runtime plugin

Use the same imports as above. Replace the host setup and load with the following example. The `beforeRequest` plugin maps `team/counter` to the verified release's `./counter` expose and refuses other requests.

```js
const gate = fabricRemotes({ pins: [{ publisher, artifactManifest: digest }], cache });
const policy = {
	name: "only_counter",
	beforeRequest(args) {
		if (args.id !== "team/counter") throw new Error("This consumer only loads team/counter");
		const { expose } = release.manifest.capabilities["demo.counter"];
		return { ...args, id: `${release.name}/${expose.slice(2)}` };
	},
};
const host = createInstance({ name: "counter_consumer", remotes: [], plugins: [gate, policy] });
const release = await adoptFrom(gate, "fleet-2", digest, { capability: "demo.counter", contractVersion: 1 });
const counter = await host.loadRemote("team/counter");
```

`node demos/consumer/peer.mjs team/summary` asks for another name, and the consumer rejects it before it loads any summary code.

A plugin of yours controls the requests that go through your host. It can rename a request, refuse it, or log it. It has no effect on modules that the `fabric` CLI loads for its own commands, and it does not configure a provider. A plugin is not a sandbox. After a module loads, it runs with the full authority of your Node process and can call `fetch` or `eval` on its own.

## Choose where the code runs

| You call | The code runs in | The state lives in |
| --- | --- | --- |
| `fabric.capabilities.load()`, `loadFrom()` or `host.loadRemote()` | Your Node process | Your process. The demo's local count is 3. |
| `fabric.services(from, id)` or `connectApplicationHost(from, id, { home })` | The provider process that started with `--application-host MODULE` | That provider. The demo's service holds 7. |

The `--application-host` module exports `startPeerApplication`, which returns an application host and the set of provider IDs it approves. Only those members can create or call its services. Each request and reply fits in 64 KiB. [Create a service and call it from two connections](operators/application-services.md#call-a-service-on-an-enrolled-provider)

For example, keep a loaded model on the provider that owns the GPU. A service there can hold that model between calls. The client sends small requests and receives results. This requires an application host that implements the service. Enrollment alone exposes no installed programs or hardware to a module.

To run a Linux command on a provider, submit a [fleet job](operators/fleet-jobs.md). To spread one command's processes over machines, open a [Span](span.md).

## Decide which code to trust

- The pin chooses the code. Its digest covers `artifact-manifest.json`, and the manifest covers every file. Anyone can write the `publisher` field in a manifest, so the digest is the real check.
- Enrollment decides which machines can serve a release. LAN announcements give address hints and never choose code.
- A pinned release runs with your permissions. Pin only code that you would run as yourself.
- A browser does none of these checks. A web build loads remotes with the ordinary Module Federation runtime, so a release loaded in a page is unverified.

## Where Fabric already loads its own remote

The CLI and SDK load Fabric's own runtime as a Module Federation remote in these places:

- A Wasm guest from `fabric run`, and a Wasm job on a provider, load the `./machine` expose.
- `fabric dashboard` loads `./control` in its Node process. [Dashboard and control](federated-control.md)
- `fabric.session()` in the SDK loads `./span`. `fabric.run()` and `fabric.submit()` start the installed CLI instead.
- `fabric open` serves the web remote, and its page boots a Wasm guest in the tab. [Browser page](operators/browser.md)

Enrollment, placement and job admission use Fabric's peer and scheduler code. A provider can run a guest without publishing a Module Federation release of its own. `manifestUrl()` from `@fabric/cli` finds the Node remote in the installed package or the built checkout.

The Node remote exposes `./machine`, `./filesystem`, `./control`, `./run`, `./sharedMemory` and `./span`. The web remote exposes `./machine` and `./filesystem`. A web page runs only the Wasm guest. It cannot start a native VM, open a Span or act as a provider.

## Boot a guest from your own program

This program loads `./machine` and runs one command in a Wasm guest on this machine. Save it as `uname.mjs` in your project or the checkout root:

```js
import { loadNodeRemote } from "@fabric/client/node";
import { manifestUrl } from "@fabric/cli";

const { run } = await loadNodeRemote(manifestUrl(), "machine");
const result = await run("uname", ["-sm"], { cpus: 1, memoryMiB: 256 });
console.log(result.exitCode, result.stdout.trim());
```

```sh
node uname.mjs
```

```text
0 Linux aarch64
```

`run()` stops the guest when the command ends. To add Fabric to an existing Module Federation host, register the remote `unkernel_remote` with the `nodeRemotes()` plugin from `@fabric/client/node-remotes`. [Node walkthrough](operators/node-and-federation.md) · [Browser and Rsbuild consumer](../demos/consumer/README.md) · [Typed imports](reference.md#the-library)
