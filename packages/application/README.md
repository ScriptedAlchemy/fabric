# `@fabric/application`

Compose persistent Module Federation capabilities on explicit hosts. A service has a name, a pinned release, a contract version, dependencies and a lifetime. Calls reuse its opened object until the service closes.

The existing [job fabric](../../README.md) still runs whole Linux or workspace commands. This package composes application services without requiring a kernel image. A worker host is a Node worker thread, and an HTTP host runs in the server process that owns it.

## Run the complete example

From a checkout with Node.js 24.20 or newer:

```sh
npm ci --ignore-scripts
npm run demo:application
```

The [application demo](../../demos/application/README.md) builds and seals two actual Module Federation releases, verifies them with caller-supplied pins, and runs a counter and its dependent service through local, worker and HTTP hosts. It checks persistent state, local object identity, remote calls, observer reattachment, release adoption and dependency teardown. It needs no Docker, guest kernel or hypervisor.

## Open a verified local service

Use the existing release gate to select executable code. The application loader delegates every open to that gate; it does not introduce another path around its pins or byte verification.

```js
import { createInstance } from "@module-federation/runtime";
import { fabricRemotes } from "@fabric/client";
import { Int, Null, capability, stream, unary } from "@fabric/application/contract";
import {
  createApplicationFabric,
  createApplicationLoader,
  createLocalApplicationHost,
} from "@fabric/application";

const Counter = capability("demo.counter", 1, {
  add: unary(Int, Int, "Add to the persistent counter"),
  read: unary(Null, Int, "Read the persistent counter"),
  countdown: stream(Int, Int, "Count down from the current value for up to this many steps"),
});

// Supply the release directory and its expected publisher and manifest digest.
const gate = fabricRemotes({ cache, pins });
createInstance({ name: "my_application", remotes: [], plugins: [gate] });
await gate.adopt(releaseDirectory);

const state = { count: 0 };
const host = createLocalApplicationHost({
  id: "main",
  load: createApplicationLoader(gate),
  resources: { state },
});
const app = createApplicationFabric({ hosts: [host] });

try {
  const counter = await app.create({
    name: "counter",
    contract: Counter,
    placement: { host: "main" },
    resources: { state: "state" },
  });
  console.log(await counter.add(4));          // 4
  console.log(await counter.add(3));          // 7
  console.log(await counter.read(null));      // 7
  console.log(counter.info.release);          // artifact manifest SHA-256
  console.log(counter.local.state === state); // true
} finally {
  await app.dispose();
  await host.dispose();
}
```

A contract is safe to import before any release loads. `app.create({ contract })` asks for that capability id and version, then refuses the instance unless the opened descriptor matches the compiled one. For generated bindings, avoid verb names reserved by the handle. These are `close`, `detach`, `info`, `local`, `invoke`, `stream` and `then`.

Every `create` and `attach` names a contract; one not built with `capability()` is refused. Hosts passed into the fabric stay owned by their caller. `create` owns the service it starts; `attach(reference, contract)` checks the descriptor and only observes.

`pins` has the same shape and trust meaning as [`fabricRemotes()`](../client/README.md#verified-releases): `[{ publisher, artifactManifest }]`. The digest authenticates the selected bytes. The publisher field alone is not a signature, and a verified release executes with the process's authority. Application releases can declare `kernels: []` in their artifact manifest.

`createApplicationLoader()` requests a persistent `gate.open()`, supplies resources and dependencies, and keeps cleanup ownership until a cancelled factory has actually finished. An explicitly supplied `release` on `app.create()` must match the opened release. The service opens the contract's one version: the gate refuses a release or loaded descriptor that does not declare it, and a gate that names another version for the capability.

## Define a capability

Share the contract from a module that does not import a host. Compile it with the helpers in `@fabric/application/contract`. Those helpers cover integers, numbers, strings, booleans, null, nullable values, arrays, string enumerations, and objects whose fields are all required. Refinements, unions, open records, and value transformations are rejected when the contract is built. One `capability()` call is one contract version; its descriptor is the existing Fabric JSON schema.

```js
import { Int, capability, stream, unary } from "@fabric/application/contract";

export const Counter = capability("example.counter", 1, {
  add: unary(Int, Int, "Add an integer to the counter"),
  count: stream(Int, Int, "Count from one to the supplied number"),
});
```

`stream(input, item, description)` declares a verb that returns items one at a time. Its output schema describes one item. On a typed handle, `counter.count(3)` returns an async iterable. Wait for each item before requesting another. Breaking out of the loop, aborting the call, closing or detaching the handle ends the stream. A loaded instance serves stream verbs through `stream(verb, input, options)` beside `invoke`. A unary call to a stream verb is refused. Remote cursors expire after 30 seconds between pulls. Each pull also has a request deadline, 30 seconds by default.

A release module imports that contract and `expose` from `@fabric/application/expose`. The result is still the current `{ descriptor, open }` ABI. `open` returns the factory's object unchanged, so colocated callers keep that object, and adds `invoke`, which decodes arguments and results on the receiving side. `close` remains the factory's own cleanup. If the returned object fails validation or cannot accept `invoke`, the adapter cleans it up before rejecting, preferring `Symbol.asyncDispose` over `close`.

```js
import { expose } from "@fabric/application/expose";
import { Counter } from "./api.js";

export const { descriptor, open } = expose(Counter, ({ resources, dependencies, configuration, signal }) => {
  const state = resources.state;
  return {
    state,
    add(amount) { state.count += amount; return state.count; },
    async *count(limit) {
      for (let value = 1; value <= limit; value++) yield value;
    },
    async close() {
      // Release resources this service acquired itself.
    },
  };
});
```

JSON null has no descriptor type. `Null` is carried as a nullable object and, on a typed call or an `expose` invoke, decodes only `null`. Generic schema validation of that wire schema also accepts an empty object. A release may use any local runtime inside the factory, including Effect; the exported `descriptor` and `open` stay plain functions and do not require the host to share that runtime.

A hand-written `descriptor` and `open` still load. The host validates generic calls against the live descriptor either way.

The factory context includes the `contractVersion` the service opened, a lifetime `signal`, the release gate's verified `readAsset(path)`, the resource and dependency dictionaries, and optional JSON `configuration`. The dictionaries preserve the objects registered on the host. Resources supplied by the host remain owned by their caller; the runtime does not automatically close a shared object when one service stops.

Each descriptor names the allowed verbs and their input/output schemas. Generic and remote calls validate both sides of the call. Direct access through `handle.local`, including colocated dependency objects, is ordinary trusted JavaScript and preserves identity and method behavior.

## Placement and bindings

Placement is explicit when more than one host is registered:

| Placement | Behavior |
| --- | --- |
| `{ host: "worker" }` | Select that registered host. |
| `{ near: "database" }` | Select the unique host advertising that resource. Zero or multiple owners are errors. |
| `{ with: "counter" }` | Select the host of a service created through this fabric. |
| `{ with: { host: "server", name: "counter" } }` | Inspect the named existing service and select its host. |
| Omitted | Allowed only when exactly one host is registered. |

`resources` maps the service's alias to a resource registered on the selected host. It does not send the resource object over a transport. Resource names on remote connections are captured by their authenticated startup handshake.

`dependencies` maps aliases to existing service names or `{ host, name }` references:

```js
const summary = await app.create({
  name: "summary",
  contract: Summary,
  placement: { with: "counter" },
  dependencies: { counter: "counter" },
});
```

When both services belong to the same host, `dependencies.counter` is the original counter object. When they belong to different hosts, it provides asynchronous descriptor methods and `invoke(verb, input, options)`. Arguments and results must satisfy the declared JSON schemas. The reserved names `then` and `invoke` do not become shortcut methods; use generic `invoke()` for those verbs.

Local hosts registered in one application fabric receive its peer resolver. A worker or HTTP server needs its peers configured in its trusted bootstrap through `createLocalApplicationHost({ resolveHost })`. Registering a client connection does not grant a remote server the caller's other connections or credentials. Same-host dependencies work without configuring peers.

Dependencies acquire retention on their source hosts. Closing a source while a dependent still uses it fails. `app.close("counter", { cascade: true })` closes the coordinator's dependents first. `app.list()` lists its created services, and `app.listHosts()` reports registered hosts and resource names.

## Hosts

### Worker

A worker starts from a trusted local module exporting `createHost(data)`. That function constructs its own gate, pins, resources and local host. The module path is local; bootstrap data is bounded JSON, not a serialized function or object graph.

```js
import { createWorkerApplicationHost } from "@fabric/application/worker";

const worker = await createWorkerApplicationHost({
  module: new URL("./host.mjs", import.meta.url),
  id: "worker",
  data: { id: "worker", directory: releaseDirectory, cache, pins },
});
app.registerHost(worker);
```

The demo's [host.mjs](../../demos/application/host.mjs) implements this bootstrap. `worker.dispose()` asks the owned host to clean up and then ends the thread. A refusal, such as a service retained by another host, leaves the worker alive so the caller can resolve the dependency and retry. If cooperative cleanup cannot finish, `worker.terminate()` explicitly kills that thread. A worker separates execution from the caller's event loop; it is not a security sandbox.

### HTTP

Expose an existing host with an explicit token, then establish an authenticated connection:

```js
import { randomBytes } from "node:crypto";
import { createHttpApplicationHost, serveApplicationHost } from "@fabric/application/http";

const token = randomBytes(32).toString("hex");
const server = await serveApplicationHost({ host, token }); // loopback, free port
const remote = await createHttpApplicationHost({ url: server.url, token, id: host.id });
```

The token grants access to the whole application host, including creating, invoking and closing its services. Use separate hosts for separate authorities. Non-loopback listeners require `tls`; clients require HTTPS outside loopback and accept an explicit `ca`. TLS certificate validation remains enabled. Browser `Origin` requests are refused.

The server's session identifier is pinned at connection setup. An old connection cannot silently use a replacement server at the same address, even when its host ID and service names match. Open a new authorized connection and explicitly attach after a server restart.

`remote.dispose()` ends that observer connection. `server.close()` stops the listener and leaves its host alive. Use `server.close({ disposeHost: true })` when the server also owns that host, or call `host.dispose()` separately. If host disposal is refused, that combined close keeps the server available for resolving dependencies and retrying. No HTTP endpoint remotely disposes the whole host.

Both transports default to a 1 MiB message limit, 256 pending requests and a 30-second request timeout. The client options are `maxMessageBytes`, `maxPending` and `timeoutMs`; the HTTP listener uses `requestTimeoutMs`. A timeout or broken connection can leave an operation's outcome uncertain. Operations are never automatically replayed.

## Enrolled peers

Pass `--application-host MODULE` to `fabric up` or `fabric join`. The module exports `startPeerApplication` with the `StartPeerApplication` signature from `@fabric/application/peer`. It returns a host and the set of approved provider IDs. Each approved member can use every operation on that host. The provider owns the host and disposes it on shutdown.

An application module receives the provider address, the live provider directory and the provider's existing peer sessions. Use `createPeerApplicationHost({ sessions, target, id })` to connect to an approved peer's named application host. Register the result with `createApplicationFabric` to place or attach services there. Requests and replies each fit in a 64 KiB small-class frame. After a provider restart, create a new connection and attach explicitly.

From a client program, `fabric.services(from, hostId)` in `@fabric/cli/sdk` opens a session with `create(definition)` and `attach(name, contract, expectedRelease)`. The session owns the services it creates and only observes the ones it attaches. `fabric bindgen --pin` generates the contracts from the pinned release. [Keep a service on an enrolled provider](../../docs/sdk.md#keep-a-service-on-an-enrolled-provider)

## Grant a guest a host function

`runWithHostCalls(runner, command, args, { contract, calls })` lets a guest command invoke a selected subset of a compiled contract's unary verbs. Each handler receives the decoded input and `{ signal }`. The runner stays caller-owned. [Host calls](../../docs/host-calls.md) explains the command's reserved streams, limits and cancellation.

## Serve a guest program

`createGuestServiceLoader` from `@fabric/application/guest-service` serves a long-running Linux command as a service. Pass it a runner such as an open Span session, the command, the contract's `descriptor` and a release digest you assign. Register the loader with `createLocalApplicationHost({ load })`. Each service instance starts one command. The command answers NDJSON requests on stdin and stdout, and produces one stream item per pull. The caller keeps ownership of the runner, and closing the service stops the command. [Python guest counter](../../demos/services/README.md#run-a-python-service-in-a-guest)

## Ownership, cancellation and cleanup

`app.create()` creates an owned service: `handle.close()` ends it, and a descriptor mismatch closes the instance that was confirmed. `app.attach({ host, name }, contract)` creates an observer of a service already running. It checks the descriptor and does not take ownership. `handle.detach()` ends only that observer. Disconnecting an HTTP client or disposing an attaching fabric leaves the remote service alive.

`app.dispose()` closes the services that coordinator created in dependency order; it does not dispose externally supplied hosts or services it only attached to. Close a worker, listener or local host according to its separate ownership rules.

A successful service name is reserved for that host process's lifetime, including after close. An old handle can therefore never refer to a different instance or release. Choose a new name for a replacement. Failed startup can reuse its name after rollback completes. `host.close(name)` is idempotent, including for a name that is no longer running. Repeated `handle.close()` calls share the successful completion; `app.close(name)` requires the service to remain owned by that coordinator.

Pass `{ signal }` to creation or invocation. Creation cancellation rolls back the attempted instance; invocation cancellation cancels that call without ending the service. An `expose` method receives per-call options as its optional second argument, such as `async read(input, options)`, and can pass `options?.signal` to its asynchronous work. One-argument methods continue to work. The service's factory context signal ends when the instance closes and is separate from invocation cancellation. Service code must cooperate with cancellation. Cleanup waits for actual in-flight work and a late-returning factory before releasing dependencies; a rejected observer wait does not prove that code has stopped.

Teardown tries all owned cleanup even when a disposer fails. If a peer cannot release a dependency retention, the host keeps the outstanding ownership record and refuses new calls on the closing instance. Retrying `host.close(name)` reconciles the release without reopening the capability or repeating its disposer. Host disposal likewise reports unresolved ownership and can be retried after the peer is reachable.

Persistence lasts within the owning host process. There is no durable restart recovery, automatic placement scheduler, migration, replica management or application CPU/RAM admission. The existing guest job fabric retains its separate admission controls and execution receipts.

## Build and pack without kernels

```sh
npm run typecheck
npm run build:packages -- --packages application
node scripts/pack.mjs release/application --packages application
```

This selects `@fabric/contract`, `@fabric/peer`, `@fabric/client` and `@fabric/application` in dependency order. It requires their compiled JavaScript but no guest kernel, federation guest bundle, CLI or browser build. The packed exports run from JavaScript under `node_modules`; checkout exports continue to run from TypeScript source.

`node --test packages/application/test/*.test.ts` checks the application runtime and transports. `npm run test:application` runs the actual federated demo as an integration gate.
