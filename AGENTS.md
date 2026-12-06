# Working in this repository

Each rule below is paired with what enforces it. If you are corrected for something not listed, fix it and add a row; if the rule is already here and nothing enforces it, add the enforcement in the same change.

| Rule | Enforced by |
|---|---|
| A new record in `demos/cluster/results/` states its `scope`, its `method` and the hash of the kernel image it ran on. | `test/results-format.test.mjs`. Earlier records are listed in `demos/cluster/results/.grandfathered`; do not add to that list. |
| A commit carries a passing suite. | `.githooks/pre-commit` (enable once per clone: `git config core.hooksPath .githooks`). |
| A test that runs `git` in a temporary repository drops inherited `GIT_*` variables. | `test/rspack-checkout.test.mjs` does; a hook run that mutates the enclosing repository shows up as a failing commit. |
| The portable workspace filesystem needs only a directory served by Fabric. | `scripts/filesystem-smoke.mjs` mounts a fresh directory in Node and Chromium guests and checks it from a native shell. |
| No file under `scripts/`, `demos/` or `packages/` imports from `lab/`; public builds never expose `lab/` modules or `./cluster` and `./memory`. | `test/public-surface.test.mjs`. |
| Public kernel builds name no lab flavour or patch, and no file under `scripts/` or `packages/` names a machine model. | `test/public-surface.test.mjs`. |
| The client and guest have no runtime dependency on each other or the provider. The provider may import the guest. Federation exposes, scripts, demos, and tests can compose packages. | `test/package-direction.test.mjs`. |
| Every package export runs from source, so a fresh clone can run `npm test` before building. | `test/package-exports.test.mjs`. |
| A packed package ships only current source modules as JavaScript: no stale build output or `.ts` that Node would have to strip, and the packed `fabric` bin passes `doctor`. The installed CLI finds the build for browser and mount benchmarks from an empty directory, and the README's library example finds the manifest and runs a guest job. | `test/pack-source.test.mjs` checks stale and missing build output; `test/packed-cli.test.mjs` packs with `scripts/pack.mjs` after a build. |
| Every command in README.md's "Ways to drive it" section runs as written. | `test/readme.test.mjs` replays its `sh` blocks on two loopback providers in an empty directory and checks the output lines the README quotes. It skips when the checkout is not built. |
| Relative links and anchors resolve in tracked and new unignored Markdown, with historical result files excluded from the scan. | `test/markdown-links.test.mjs`. Link a removed file at a pinned commit. |
| Removed public names stay out of code and docs. Historical benchmark sections and specific guards are allowed. | `test/removed-names.test.mjs` checks the inventory in `test/removed-names.json`. |
| Remote execution uses the enrolled guest and workspace job contracts. Retired clients, standalone execution servers, federation proxies and page-ownership models stay deleted. | `test/public-surface.test.mjs` checks source paths, package exports and federation exposes; `test/compute.test.mjs` refuses the retired HTTP routes. |
| Shared wire types come from `@fabric/contract`; a shape the contract does not define lives in the module that owns it, not in a stand-in file. | `test/package-direction.test.mjs`. |
| Contract wire values are parsed, not cast. | packages/contract/test/boundary-call-sites.test.ts checks the contract package and its consumers. |
| A workspace receipt must match the submitted process and workspace. A process stopped at its deadline is not a successful exit. Workspace output waits for HTTP backpressure. | `test/workspace-stream.test.mjs` checks receipt mismatches, a handled SIGTERM, blocked output, and cancellation. |
| Fleet scheduling may retry a confirmed admission refusal. It never replays a guest job after an unconfirmed submission or a lost accepted run. | `test/membership.test.mjs` exercises moving membership, refusal, disconnects before and after acceptance, and the queue deadline over pinned TLS. |
| Enrolled providers admit concurrent jobs up to their core and guest-RAM budgets. An explicit `--max-jobs` cap limits and advertises job slots. | `test/fleet-native.test.mjs` checks overlapping Wasm and native guests, RAM queuing and serial admission through both enrollment commands. `test/provider-memory-budget.test.mjs` checks CPU and memory reservations over TLS. |
| Guest admission checks live host headroom above the memory floor and reserves each starting guest's estimated working set against it. Fleet offers expose headroom while preserving the separate declared-RAM budget. | `test/host-memory.test.mjs` checks the host readers and cache. `test/provider-memory-budget.test.mjs` checks the live guard over TLS, `test/membership.test.mjs` checks placement and refusal recovery, and `test/fleet-native.test.mjs` checks `--memory-floor-mib` on `up` and `join`. |
| Batch file validation finishes before dispatch. Exit zero requires every queued job to finish successfully, and results retain input order. | `test/membership.test.mjs` exercises the installed `fabric batch` command. |
| A fleet benchmark proves each job's expected digest and identifies physical hosts independently of provider names or keys. | `packages/bench/test/harness.test.ts` checks the `one` and `all` workload, per-job placement and digest failures, and schema-2 network labeling. |
| A workspace benchmark receipt records Node and tsc versions from its workspace owner. | `packages/bench/test/harness.test.ts` checks toolchain capture, validation and historical schema-2 compatibility. |
| A joined provider admits workspace commands only from its own TLS identity and from locally approved TLS identities, each backed by current membership. `fabric approve` with a provider's own ID succeeds without a change. | `test/membership.test.mjs` exercises submission, cancellation, identity matching, self-admission and self-approval. |
| A wildcard provider listener prefers the IPv4 selected by the default route. An explicit bind advertises that address. | `packages/cli/test/listen-address.test.ts` checks a host with Docker and a secondary subnet, explicit binds, and networks without a default route. |
| An admitted job can be cancelled by its submitting credential during a seed outage. New admissions still fail closed. | `test/membership.test.mjs` stops the seed during guest and workspace jobs. |
| An exporting provider always receives grants for its own export. Fleet placement sends a mount job only to a provider that receives grants for every export it mounts, and refuses it before submission when none, or not its pinned provider, does. | `test/share-mount.test.mjs` places unpinned and pinned jobs under `--allow OTHER`, through the pool, `fabric batch` and `fabric run --preset fleet`. |
| A provider runs an unpinned guest job in its native VM when its own probe passes and the job needs nothing only Wasm does. Otherwise the Wasm receipt says why it fell back. A pinned backend never falls back. | `test/fleet-native.test.mjs` runs loopback providers with and without a usable native image, a mount, a small job, a pinned job and a cancellation. |
| The `fabric open` API listens on loopback and refuses a request without the session token from the printed URL or with another `Origin`. | `packages/cli/test/open.test.ts`; `demos/browser/smoke.mjs` drives the page against two loopback providers. |
| `fabric run` resolves the provider identity before starting a guest. | `packages/cli/test/cli.test.ts` puts the state directory at an unwritable path for both presets. |
| A bundled consumer can run a Linux command through an adopted Fabric release. Refused releases execute no code. | `npm run test:consumer` runs `scripts/release-smoke.mjs` with two sealed Node remotes, mid-run adoption, and invalid releases. |
| The demo gate runs every demo smoke that needs only a built checkout. The services smoke takes guest runtime archives separately. | `test/demo-smokes.test.mjs` checks `npm run test:demos` against the smoke files. |

Judgment calls, which nothing enforces:

- Compare two kernel changes on images built from one tree that differ only in the change, in alternating runs, and report every run.
- A result from a local socket is not a hardware result. Say which it is.
- State what a number does not show next to the number.
