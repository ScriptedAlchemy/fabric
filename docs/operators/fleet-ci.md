# Run Linux CI in Fabric guests

Use `runs-on: fabric-linux` when either x64 or ARM64 can run the job. GitHub assigns one idle listener. Each job gets one fresh Linux VM with four vCPUs and 8 GiB. Two idle listeners reserve eight vCPUs and 16 GiB across the pool. A single job uses one machine. Use `fabric-linux-x64` or `fabric-linux-arm64` for a native binary and every job that consumes it.

Run `fabric ci doctor .github/workflows/ci.yml --job benchmark-harness` before changing a job. It reads local YAML and flags long or dynamic timeouts, Docker actions and services, write permissions, Tailscale enrollment and artifact transfers between jobs. Exit 1 means review the findings. Exit 2 means the input needs fixing. It cannot inspect shell commands, follow composite actions, authorize a workflow or check live capacity.

Keep the usual checkout and test steps. GitHub still owns logs, artifacts and cancellation. The listener starts before checkout. No project code runs on the submitter. The label does not install dependencies or apply `fabric.ts`. Run the project's ordinary install and test commands inside the guest. Keep jobs that need a Docker daemon, another VM or hosted-only OIDC on their current runners.

## Fabric pull requests

The [PR workflow](../../.github/workflows/unkernel.yml) asks GitHub for one macOS job and six Linux jobs on an internal PR. The macOS helper checks cache keys and selects the first Linux jobs. The kernel job selects the two smoke jobs after the image steps. The existing Linux submitter starts disposable GitHub Actions listeners through Fabric. The submitter needs no inbound endpoint or separate repository.

| Work on a same-repository PR | Preferred label | When unavailable |
| --- | --- | --- |
| Type checks, tests and Go race tests for VZ networking | `fabric-linux` | Hosted x64 |
| Linux helpers compatible with glibc 2.35 | `fabric-linux-arm64` | Hosted Ubuntu 26.04 ARM64 |
| Tests and Go race tests for Span and Bazel | `fabric-fleet`, then `fabric-linux` | Hosted ARM64 |
| x64 smoke, Chromium and demos | `fabric-linux-x64` | Hosted x64 |
| ARM64 smoke | `fabric-linux-arm64` | Hosted ARM64 |
| Wasm kernels and three native images | `fabric-linux` for cache hits | One hosted Docker job |

With both architectures idle, all six Linux jobs can use Fabric. The trusted submitter uses Docker to prepare the runner images. A PR that needs to compile a kernel or build a guest image uses one GitHub runner because the enrolled CI guests have no Docker daemon. Never mount a provider’s Docker socket into a job. Cold ARM64 and Wasm builds use hosted ARM64. If x86 is also cold, that job installs pinned binfmt support for the x86 build. A lone x86 miss uses hosted x64. Each [native image](../../.github/actions/pr-image/action.yml) has its own exact cache key, source and payload verification, and artifact. A cache eviction between lookup and restore fails the guest job with a rerun instruction.

A failed macOS helper still allows the Linux jobs to run. Missing routing outputs select the hosted defaults. The kernel job computes the Wasm cache key from its own checkout. Each native image step runs even if an earlier build fails. Both smoke jobs run whenever the Wasm pair was uploaded successfully. A failed build still fails the gate.

The [Wasm kernel key](../../scripts/fleet-ci/kernel-inputs.mjs) covers the vendored source, build scripts, and the locked `unkernel` package that supplies the guest files. Updating an unrelated npm dependency leaves that key unchanged. When the key matches the [checked-in kernels](../../.github/kernel/inputs), CI unpacks both files and verifies their checksums. Otherwise it looks for an exact cache hit before it builds them.

The [availability timer](../../scripts/fleet-ci/fabric-pr-availability.timer) publishes only a timestamp and idle labels once a minute in the `fabric-ci-routing` environment variable `FABRIC_IDLE_RUNNERS`. Keep this environment free of secrets and protection rules. The workflow uses `deployment: false`. Each routing job can read the environment variable when it starts, including after a long wait for macOS. [Routing](../../scripts/fleet-ci/routing.mjs) checks the timestamp at selection time, including after image builds. A long build can outlast its snapshot, sending smoke jobs to GitHub. A missing, invalid, future or three-minute-old snapshot sends Linux jobs to GitHub. A busy, offline or absent label can also increase the hosted count. Each registration accepts one job at a time. Jobs sharing a label can queue. A listener that goes offline after selection can leave a job queued until it returns. A new snapshot cannot move a queued job. Cancel and rerun after checking whether any work already ran.

Main keeps the separate hosted image builds and preview signing. Its dedicated fleet job still requires `fabric-fleet`. Physical KVM, RDMA and two-machine probes need a separate trusted hardware run.

## Trust boundary

Keep the [repository approval policy](https://github.com/ScriptedAlchemy/fabric/settings/actions) set to require approval for all outside contributors. Review the workflow and routing code before approval. The supplied workflow sends forks to hosted runners and skips the dedicated fleet check. A PR can change runner requests and consume a listener before the guest hook rejects it. Refusal does not trigger a hosted retry. The [job hook](../../scripts/fleet-ci/job-started.sh) runs before checkout, removes the guest's credential files and checks the event against the [runner policy](../../scripts/fleet-ci/hook.mjs). It rejects forks even if the PR changes its requested labels. Only same-repository PRs and main pushes or dispatches in this workflow qualify. Restrict branch write access to trusted contributors.

A listener accepts one job, then exits with its VM. The user service locks the registration directory for each submission. The submitter records the CLI report separately from guest output. After a lost or interrupted run, the next activation waits out the full 59-minute guest limit before reusing that registration. A confirmed exit or pre-dispatch refusal allows the normal one-minute restart. The hold assumes providers enforce the guest timeout. Leave `.fabric-report` and `.fabric-hold` in place during recovery.

An idle listener retires after 15 minutes so a 35-minute test job fits in the 59-minute lifetime. Each waiting listener reserves four CPUs and 8 GiB. [Startup](../../scripts/fleet-ci/start.sh) requires a private work disk, mounts it for the checkout, temporary files and caches, then drops root and sets `no_new_privs`. The [submitter](../../scripts/fleet-ci/submit.sh) sends only the three registration files over stdin. No host checkout, Docker socket, Fabric identity or admin token is mounted. The listener itself holds credentials in memory. Rotate a registration after a suspected compromise.

GitHub and package registries need outgoing traffic. On QEMU the new image blocks routes to the host gateway, private IPv4 ranges, link-local and shared address space, preserves the DNS forwarder and disables IPv6 on the guest interface. These guest rules supplement the event policy. Direct networking still uses the provider's network and resolver. Host-enforced egress isolation would be needed to admit untrusted jobs. Existing registrations need the rebuilt image to gain these routes.

## Provision a listener

1. On a trusted machine of each architecture, build the [image](../../scripts/fleet-ci/Dockerfile) from a reviewed revision. Both architectures use Ubuntu 26.04 with zstd and the pinned Node, Go and runner images. The [release build](../../scripts/build-native.mjs) uses `readelf` to check the ARM64 RoCEv2 helper and peer addon for compatibility with glibc 2.35 before upload. Transfer each image to the submitting machine with `docker save` and `docker load` if needed. Use separate tags. Record the local image ID and architecture **on the submitter**.

   ```sh
   docker build -t fabric-ci:arm64 scripts/fleet-ci
   docker image inspect --format '{{.Id}} {{.Architecture}}' fabric-ci:arm64
   ```

2. Check `fabric status` on the submitter for an eligible native Linux provider with direct guest networking, sufficient memory, CPU and runtime. Use its existing enrollment. Install Node 26, GitHub CLI and the managed Fabric CLI there. Set `PATH` with absolute directories and `FABRIC_HOME` in a private `~/.config/fabric-ci.env`. Create a dedicated GitHub Actions environment named `fabric-ci-routing` with no secrets. The publisher needs GitHub access to list repository runners and set that environment’s variable. Install util-linux for `flock` on the Linux submitter. Keep that access on the submitter.
3. [Register repository runners](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/adding-self-hosted-runners) in separate private directories under `~/.local/share/fabric-ci`. Give both the `fabric-linux` label. Add `fabric-linux-arm64` to the registration in `arm64/` and `fabric-linux-x64` to the one in `x64/`. Leave host runner services disabled. Keep registration files outside all build contexts. Create private `arm64.env` and `x64.env` alongside the directories. Each contains `IMAGE=sha256:…` and `PLATFORM=arm64` or `PLATFORM=amd64`. Run one listener per registration.
4. From a trusted checkout on the submitter, install the scripts and user units. The template uses the existing `fabric.service`. Keep the original `fabric-fleet` registration and its service separate.

   ```sh
   install -d -m 700 ~/.local/share/fabric-ci ~/.config/systemd/user
   install -m 755 scripts/fleet-ci/submit.sh ~/.local/share/fabric-ci/
   install -m 644 scripts/fleet-ci/availability.mjs ~/.local/share/fabric-ci/
   install -m 644 scripts/fleet-ci/fabric-pr*.service scripts/fleet-ci/fabric-pr-availability.timer ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now fabric-pr@arm64 fabric-pr@x64 fabric-pr-availability.timer
   ```

Check `journalctl --user -u fabric-pr@x64 -u fabric-pr@arm64 -u fabric-pr-availability.service` and the repository's Actions runners. Rebuild after a tool or runner pin changes. Update the ID in the matching environment file before the next guest starts. Fabric caches the exported image and each provider's read-only root.

For an existing Fabric pool, add the two labels from step 3 to each corresponding PR registration after merge. Install the updated publisher from step 4. Check the next snapshot for the shared label and the correct architecture pin on each idle runner. An older snapshot with unknown labels sends new PRs to hosted runners. Let jobs that already requested the old labels finish, then remove the old labels from GitHub. Keep `fabric-fleet` on its dedicated registration. The service instance names and registration directories stay the same.

To return PR Linux work to hosted runners, stop the availability timer, delete `FABRIC_IDLE_RUNNERS` from the `fabric-ci-routing` environment and start a fresh run. Let already assigned jobs finish before disabling the new listener units. Keep the original dedicated listener for main.

To restore the previous routing after a revert, leave the timer stopped while you restore the previous revision's architecture labels on the two PR registrations. Install its `availability.mjs` and check that its matching workflow has landed. Restart the timer and verify the published snapshot against the idle runners. Remove the replacement labels only after all jobs requesting them have drained. No registration needs to be recreated.

## Pilot one manual job in a second repository

After review and merge, use the trusted Linux submitter and the unit template above. Keep the two registrations scoped to the second repository. For TraceDecay, its base-branch runner policy must approve the exact manual workflow before that workflow lands. Regular CI, fork checks and releases stay hosted.

1. Build on each native architecture from the reviewed Fabric revision. Set `arch=amd64` on x64 and `arch=arm64` on ARM64. Use the full, case-sensitive workflow reference and job ID. The image stores this policy outside the checkout. A missing or unreadable policy fails closed.

   ```sh
   policy='ScriptedAlchemy/tracedecay/.github/workflows/fabric-pilot.yml@refs/heads/master#benchmark-harness'
   docker build --build-arg RUNNER_POLICY="$policy" -t "tracedecay-ci:$arch" scripts/fleet-ci
   docker image inspect --format '{{.Id}} {{.Architecture}}' "tracedecay-ci:$arch"
   ```

2. Load both images on the submitter. Verify each image ID and architecture there. Register `tracedecay-x64` and `tracedecay-arm64` in the corresponding private directories from step 3. Give both the custom label `fabric-linux`. Use `--no-default-labels` and add `fabric-linux-x64` or `fabric-linux-arm64` respectively. Match each `.env` file to its image ID and platform. Keep the host listeners stopped.
3. Start one unit at a time with `systemctl --user enable --now fabric-pr@tracedecay-x64` or `systemctl --user enable --now fabric-pr@tracedecay-arm64`. Dispatch **Fabric Linux harness** on `master` twice on each architecture. Check the Actions runner name and result, then match the unit journal to `fabric explain JOB` for the provider, image transfer or cache hit and guest exit. Confirm a new workspace each time. After verification, enable both units together.
4. Verify cancellation and an empty pool separately. The 15-minute Fabric admission deadline limits each listener submission. A single-label Actions job can still queue while both listeners are offline. Cancel queued work in Actions. Check the Actions result and Fabric exit before another dispatch. Leave the registration hold intact after an uncertain exit. Never resubmit work that might have started. Hosted fallback requires a routing decision before assignment, as in Fabric's PR workflow.

To roll back, disable the manual workflow, drain assigned work, then run `systemctl --user disable --now fabric-pr@tracedecay-x64 fabric-pr@tracedecay-arm64`. Remove only those two registrations from TraceDecay after confirming both guests exited. Fabric's own listeners and the hosted harness continue independently.
