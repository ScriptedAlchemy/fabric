# Keep service state across calls

`@fabric/application` opens long-lived JavaScript services from verified Module Federation releases and keeps their state in the host process between calls. Use a service when a later call needs what an earlier call left in memory. Pick a [provider job](fleet-jobs.md) for a Linux command or a [Span](../span.md) to distribute eligible child processes. The first three examples ran on `node-alpha` on December 14, 2026, at Fabric `ab02611f`.

## A job keeps nothing

Write a file in one guest, then read it from the next:

```sh
fabric run --no-project --preset local -- sh -c "echo 4 > /tmp/count"
fabric run --no-project --preset local -- cat /tmp/count
```

```text
cat: can't open '/tmp/count': No such file or directory
```

The block leaves out the job and exit lines each command prints on stderr.

## Call a service twice

The counter demo in `demos/application` has a `Counter` contract with `add`, `read` and a `countdown` stream, and a `Summary` contract that reads a counter. This program builds the demo's release, opens a counter on a local host and calls it. Save it as `counter.mjs` in the checkout root:

```js
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplicationFabric } from "@fabric/application";
import { Counter, Summary } from "./demos/application/src/api.js";
import { createDemoHost } from "./demos/application/host.mjs";
import { buildApplicationRelease, publisher } from "./demos/application/release.mjs";

const dir = await mkdtemp(join(tmpdir(), "counter-"));
const release = await buildApplicationRelease(join(dir, "release"), "first");
const pins = [{ publisher, artifactManifest: release.digest }];
const { host } = await createDemoHost({ id: "main", directory: join(dir, "release"), cache: join(dir, "cache"), pins });
const app = createApplicationFabric({ hosts: [host] });
try {
  const counter = await app.create({ name: "counter", contract: Counter, placement: { host: "main" }, resources: { state: "state" } });
  console.log("add 4  ->", await counter.add(4));
  console.log("add 3  ->", await counter.add(3));
  console.log("read    ->", await counter.read(null));
  const summary = await app.create({ name: "summary", contract: Summary, placement: { with: "counter" }, dependencies: { counter: "counter" } });
  console.log("summary ->", { ...await summary.read(null) });
} finally {
  await app.dispose();
  await host.dispose();
}
```

```sh
node counter.mjs
```

```text
add 4  -> 4
add 3  -> 7
read    -> 7
summary -> { count: 7, release: 'first' }
```

The second call started from 4. A separate summary service read the same count. The state lives in the host's `state` resource.

## Check the other hosts

The demo repeats these checks through a worker thread and an authenticated HTTP server on loopback, reattaches an HTTP observer, adopts a second release and tears the services down in dependency order. It needs no kernel, Docker, hypervisor or provider.

```sh
npm run demo:application
```

```text
Application fabric passed: local objects, worker calls, HTTP loopback reattachment, pinned releases, and dependency teardown.
```

All three hosts ran on one machine, so this check covers composition and lifetime only. [What each check proves](../../demos/application/README.md)

## Call a service on an enrolled provider

Run `node demos/consumer/peer.mjs` in a built checkout. It starts two temporary providers on one computer. Only `fleet-2` publishes the counter and starts an application host. The final line shows that a second client can read the service's state.

```text
Second connection to fleet-2 read 7. Local count stayed at 3.
```

To use this pattern in your own program, give the provider [a host module](../../demos/consumer/peer.mjs) with `--application-host MODULE`. Its `startPeerApplication` chooses the releases, resources and caller IDs that the host accepts. Each approved caller can use every operation on that host. A provider can serve a release without granting access to a running service.

On the client, generate typed bindings from the trusted release pin with `fabric bindgen --pin "$FABRIC_PIN"`. Then open one session that owns the service and one that observes it. Both use the caller's enrolled Fabric home.

```ts
import { contracts, createFabric, releasePin } from "./fabric.generated.ts";

const Counter = contracts["demo.counter"];
await using fabric = createFabric();
await using owner = await fabric.services("fleet-2", "counters");
const visits = await owner.create({
  name: "visits", contract: Counter, release: releasePin.artifactManifest, resources: { state: "state" },
});
await visits.add(7);

await using observer = await fabric.services("fleet-2", "counters");
const reader = await observer.attach("visits", Counter, releasePin.artifactManifest);
console.log(await reader.read(null));
```

Disposing `owner` closes `visits`. Disposing `observer` only detaches. Keep the owner session open when several clients should reuse a resource, such as a loaded model. Send small requests and results. Each request and reply must fit in 64 KiB. [Service sessions in the SDK](../sdk.md#keep-a-service-on-an-enrolled-provider)

## Limits

- A service lives as long as its host process, and nothing restores it after a crash. Fabric never replays a lost call. This session did not exercise either case. [Ownership and cleanup](../../packages/application/README.md#ownership-cancellation-and-cleanup)
- A service runs a pinned release's code with the full authority of its host process.
- The examples above run JavaScript services. To serve a Python or other program from a guest, see the [guest counter](../../demos/services/README.md#run-a-python-service-in-a-guest).

`app.dispose()` closes the services that coordinator created, dependents first, and `handle.detach()` ends only an observer. [Ownership, cancellation and cleanup](../../packages/application/README.md#ownership-cancellation-and-cleanup)

## Go further

- [Define a capability and place services](../../packages/application/README.md).
- [Pack the application runtime without kernels](../../RELEASING.md#application-packages-without-kernels).
- `npm run test:application` runs the lifecycle and transport tests and the demo.
