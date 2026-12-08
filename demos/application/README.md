# Persistent application services through Module Federation

Run from the repository root with Node.js 24.20 or newer:

```sh
npm ci --ignore-scripts
npm run demo:application
```

For a standalone run, copy this demo’s project files to an empty directory and
install the three [application tarballs](../../RELEASING.md#application-packages-without-kernels).

```sh
npm install /absolute/path/to/release/application/*.tgz
npm run typecheck
npm start
```

[The type check](typecheck.ts) compiles against the same counter and summary contracts used by the demo. The demo builds its own small releases. It needs no Linux kernel, Docker, hypervisor or running provider fleet. It prints:

```text
Application fabric passed: local objects, worker calls, HTTP loopback reattachment, pinned releases, and dependency teardown.
```

## What runs

The [counter contract](src/api.js) compiles `add` and `read` to the descriptor dialect. The [counter release](src/counter.js) exposes that contract; its state comes from a host-owned object and stays on the same object across calls. The [summary](src/summary.js) depends on an already opened counter and reads its state. The caller imports the same contract and gets asynchronous `add` and `read` methods after the opened descriptor matches.

[release.mjs](release.mjs) builds and seals two Module Federation releases with different labels and `kernels: []`. [host.mjs](host.mjs) supplies their expected pins to `fabricRemotes()`, adopts the release, and creates the local host through `createApplicationLoader()`. The worker uses that same module's `createHost(data)` bootstrap.

[smoke.mjs](smoke.mjs) verifies:

| Check | Evidence in the demo |
| --- | --- |
| Persistent local state | Adding 4 and then 3 produces 7 through one opened counter. |
| Resource identity | `counter.local.state` is the exact object registered on the local host. |
| Colocated dependency identity | The summary receives the actual counter object. |
| Dependency lifetime | Closing the counter while a summary retains it is refused. |
| Worker execution | A second counter runs in a Node worker thread; a local summary calls it through an asynchronous dependency binding. |
| HTTP execution | A counter runs behind an authenticated loopback application server. |
| Observer reattachment | A fresh authorized connection attaches to the existing HTTP counter and sees its state; disposing that observer does not destroy the counter. |
| Release pinning | Adopting the second release changes a newly created summary while existing instances remain bound to the first release. |
| Schema validation | An invalid counter argument is refused by the typed method and by generic `invoke`. |
| Contract match | The caller's compiled descriptor accepts the descriptor opened from the sealed release. |
| Cleanup | Dependents close before their sources, and each counter closes once. |

All three hosts run on the same physical machine. This is a functional application-composition check, not a multi-machine performance result or evidence of a distributed kernel. HTTP persistence is persistence within the server's process; the demo does not recover a service after a host crash.

## Service graph

| Service | Host | Dependency |
| --- | --- | --- |
| `counter` | Local process | Host-owned `state` resource |
| `summary` | Local process | Original local counter object |
| `worker-counter` | Worker thread | Worker-owned `state` resource |
| `worker-summary` | Local process | Asynchronous reference to the worker counter |
| `http-counter` | HTTP server on loopback | Server-owned `state` resource |
| `summary-v2` | Local process, second release | Original local counter object from the first release |

The temporary release directories, caches, worker and listener are cleaned up after the checks. No packages are published, and no external provider or user service is contacted.

The [application package guide](../../packages/application/README.md) covers placement, bootstrap configuration, tokens and TLS, cancellation, cleanup retries, name reservation and kernel-free package installation. `npm run test:application` runs this same integration check; `npm run test:demos` includes it with the repository's other demos.
