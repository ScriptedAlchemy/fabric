# Developer contention run

Use an ARM64 Docker client with an enrolled native Fabric provider, the [mix base image](../../native/span/mix-work/README.md) and a built CLI. The base supplies Chromium, Node and system tools. This run builds and tests upstream checkouts. It does not run the sample project in the base image.

Prepare the image once. The build needs network access and stores both repositories, the Rust toolchain, browser and dependencies in the image. Leave room for the Docker build, the exported root and the provider disk cache.

```sh
context=$(mktemp -d)
git clone --revision=adef82d5ce8b676bf980cf019ca89b5c4a9ac973 --depth=1 https://github.com/web-infra-dev/rspack.git "$context/rspack"
git clone --revision=1aeee2d73bea54fbc15c2e31d7f5b6cb47174e5d --depth=1 https://github.com/pingdotgg/t3code.git "$context/t3code"
docker build --build-arg BASE=fabric-span-mix:real -f scripts/developer-mix/Dockerfile -t developer-mix:local "$context"
```

Replace ALPHA and BETA with distinct enrolled provider names. Use a new output path for each run.

```sh
node scripts/developer-mix/run.mjs --image developer-mix:local --provider ALPHA --out one
node scripts/developer-mix/run.mjs --image developer-mix:local --provider ALPHA --peer BETA --out two
```

The single host needs 20 available cores and 60 GiB of guest budget. The second command moves T3 Code to BETA. Add `--only rspack`, `--only t3code` or `--only browser` for a solo control. Establish a warm root on each provider before comparing elapsed times.

- Rspack compiles its native binding and JS packages with `pnpm run build:cli:dev`, then builds and runs its own basic example.
- T3 Code verifies that it is running as root in a native Fabric guest by checking for the `fabric.control` virtio port. It maps `localhost.` to `127.0.0.1` in the disposable guest's `/etc/hosts`, then clones and verifies the pinned Git checkout. It hands the checkout, a private home with the image's Playwright bundle, and a private temporary directory to UID/GID 1000. That account restores the frozen dependency archive and runs the repository's root `pnpm test` with supplementary groups cleared.
- Headless Chromium takes mobile, tablet and desktop screenshots at double resolution and prints the upstream READMEs and T3 documentation, and checks that each heading survives PDF text extraction. First render includes browser launch. The browser stops when it finishes the documents.

Stock native Fabric guests have only the loopback interface. Fabric has no flag to enable guest networking. The T3 runner accepts guests with attached interfaces and always exports `npm_config_offline=true` for restore and tests. The T3 log lists the guest's interfaces for diagnostics. T3's browser tests use the guest's network independently of npm's setting. The separate Chromium documentation and interaction workloads block external requests.

The command retains the plan, Fabric receipts, per-job logs and result. The root guest wrapper writes `/out`, saving diagnostics even on workload failure. Use the runner exit code and `result.json` for success. The T3 log records the restore identity, home, temporary directory, npm offline setting, and final stage and exit status. The common interval comes from the owner's start and end file modification times. It includes cloning and preparation, so it can show simultaneous activity even if the browser finishes before the test runner starts. Guest durations use each VM's uptime. `cloneSeconds` ends at the pinned checkout check and `testSeconds` starts after the dependency restore succeeds.

For a mixed run to pass, the browser and Rspack must still be active during the T3 test phase. The runner reports that narrower interval as `testOverlapMs`. The reported page p95 includes rendering, screenshots, printing and text extraction. It measures document processing under load, excluding interactive input latency and network access.

If the root command stops early, repeat `--t3-package` once per remaining directory, for example `--t3-package apps/web --t3-package apps/server`. This uses the same guest setup and npm policy, and runs those packages' own `pnpm test` scripts sequentially in a fresh clone. It records the subset, continues after a package failure and exits nonzero if any package failed. Keep this follow-up separate from full-suite timings.

Isolated Docker and KVM controls without external network access reproduced two upstream web failures at the pinned T3 Code revision. The read-aloud math case reached its existing 15-second timeout after speech-rule-engine attempted to load a CDN map and raised an unhandled JSON parse error. ChatMarkdown's favicon privacy case failed after the public favicon request failed and the component replaced the image with its fallback. Both failures make the root workload exit nonzero when they occur.

## The same projects in a span

[`span/`](span) holds an image recipe and a script for one span across two providers. The script builds Rspack and runs three T3 Code test packages at once. [A day with Fabric](../../docs/day-to-day.md) has the commands and the measured times.

```sh
docker build -t dev:tools --build-arg BASE=developer-mix:local scripts/developer-mix/span
```

Copy `/work/rspack` and a T3 Code checkout with its dependencies to a directory on the origin host, add `span/check.sh` beside them and share that directory. The recipe moves the toolchains out of `/root` and adds a `pnpm` that picks the version each project pins.

## Solo Chromium interactions

Run the interaction job on one native provider with 3 available cores and 4096 MiB of guest budget.

```sh
node scripts/developer-mix/run.mjs --image developer-mix:local --provider ALPHA --out interactions --only interact
```

The job verifies the SHA-256 of the pinned T3 Code README at `/work/README.md`. It renders the
document without images in an offline context with a fresh Chromium profile and a 1200 × 720 viewport.
It alternates five wheel inputs and five clicks on the **Trademarks and forks** link.
Each action starts at the top of the document with no fragment. Reset, hit testing, and pointer
positioning happen before dispatch. The wheel must scroll 380 CSS pixels. The click must navigate to
`#trademarks-and-forks` and bring the matching heading into view. Confirmation requires a matching
trusted input and the expected state on three successive animation frames.

Read the JSON record in `interactions/outputs/interact/log`. It contains the Chromium version and
executable hashes, warm frame timestamps, and one ordered record per scheduled action. Scheduled and
actual dispatch times use the Node driver's monotonic clock. Frame and input timestamps use the
page's monotonic clock. The confirmed duration runs from the driver's Playwright input call through
receipt of the verified state, including protocol overhead. Chromium receives input through its
debugging protocol, which bypasses OS input. Animation frames show that the browser reached the
expected state. They cannot establish when pixels reached a display.

A confirmed action has a duration. A timeout, wrong fragment, setup or driver error, or expired
dispatch slot makes the workload exit nonzero. Failed or missed actions keep their reason and any
observed state. Slots start 400 ms apart. The page allows 1.5 s from when it starts observing an
action. Frame cadence is diagnostic. Chromium can start scrolling before the wheel listener runs,
so the event records its own target alongside the pre-dispatch hit. The default contention run still
uses the document batch.

Run the failure controls directly in the image.

```sh
docker run --rm --network none -i developer-mix:local node - --self-check < scripts/developer-mix/interact.cjs
```

Self-check mode succeeds when the trusted wheel is prevented and times out at the original offset,
and the trusted click lands on a missing fragment without scrolling. It emits a self-check record
without confirmed durations. The solo runner accepts workload records.

To reproduce either mode outside the image, use the retained README, the directory containing the
installed Playwright and marked modules, and a local Chromium executable. Add `--self-check` to run
the failure controls.

```sh
node scripts/developer-mix/interact.cjs --readme "$readme" --reader-modules "$modules" --executable "$chromium"
```

## Hardware observations

The [loaded-host record](../../demos/cluster/results/developer-mix-2026-12-12.json) includes one matched pair. The initial trial put T3 Code on a second provider. The next put all three jobs on one provider. Both used warm roots. The Rspack build and bundle check took 133 seconds with two hosts and 208 seconds with one. Chromium processed the same 89 documents in 59 and 48 seconds respectively. T3's root command stopped at the same OpenCode upgrade timeout in both runs. It reached 34 packages. The remaining packages ran separately. Varying background load, the single pair and the failed test command preclude a full-suite speedup claim.

The matched pair used the Dockerfile before the Electron runtime and libsecret development headers were added. To reproduce the desktop follow-up, build the current image and pass `--t3-package apps/desktop`.

Counting the 34 packages in one root trial, the five remaining packages that produced summaries, and the final desktop retry gives 20,119 passed, eight failed and 12 skipped. The web runner also reported an unhandled JSON parse rejection. The failures were in OpenCode (one), server (five) and web (two). The record keeps the unsuccessful desktop setup attempts separately. These counts combine package runs across images and are not the outcome of a single passing command.
