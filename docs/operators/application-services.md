# Keep service state across calls

`@fabric/application` opens long-lived JavaScript services from verified Module Federation releases and keeps their state in the host process between calls. Use a service when a later call needs what an earlier call left in memory. Pick a [provider job](fleet-jobs.md) or [Span](../span.md) when the work is a Linux command, because each job boots a fresh guest and keeps nothing. The output below came from `node-alpha` on December 14, 2026, at Fabric `ab02611f`.

## A job keeps nothing

Write a file in one guest, then read it from the next:

```sh
fabric run --no-project --preset local -- sh -c "echo 4 > /tmp/count"
fabric run --no-project --preset local -- cat /tmp/count
```

```text
cat: can't open '/tmp/count': No such file or directory
```

The block leaves out each command's receipt on stderr.

## Call a service twice

The counter demo in `demos/application` has a `Counter` contract with `add` and `read`, and a `Summary` contract that reads a counter. This program builds the demo's release, opens a counter on a local host and calls it. Save it as `counter.mjs` in the checkout root:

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

The second call started from 4, and a second service read the same count. The state lives in the host's `state` resource.

## Check the other hosts

The demo repeats these checks through a worker thread and an authenticated HTTP server on loopback, reattaches an HTTP observer, adopts a second release and tears the services down in dependency order. It needs no kernel, Docker, hypervisor or provider.

```sh
npm run demo:application
```

```text
Application fabric passed: local objects, worker calls, HTTP loopback reattachment, pinned releases, and dependency teardown.
```

All three hosts ran on one machine, so this checks composition and lifetime. It is not a multi-machine result. [What each check proves](../../demos/application/README.md)

## Limits

- A service lives as long as its host process, and nothing restores it after a crash. Fabric never replays a lost call. This session did not exercise either case. [Ownership and cleanup](../../packages/application/README.md#ownership-cancellation-and-cleanup)
- A provider can host services for its approved peers with `--application-host MODULE`. This session did not run it. [Enrolled peers](../../packages/application/README.md#enrolled-peers)
- A service runs a pinned release's code with the full authority of its host process.

`app.dispose()` closes the services that coordinator created, dependents first, and `handle.detach()` ends only an observer. [Ownership, cancellation and cleanup](../../packages/application/README.md#ownership-cancellation-and-cleanup)

## Go further

- [Define a capability and place services](../../packages/application/README.md).
- [Pack the application runtime without kernels](../../RELEASING.md#application-packages-without-kernels).
- `npm run test:application` runs the lifecycle and transport tests and the demo.
