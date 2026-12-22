# Run Linux CI in Fabric guests

The Fabric CI coordinator starts a native guest when GitHub assigns work to a repository runner scale set. It runs one single-use runner per guest and starts zero guests for an empty queue. The ARM64 scale set has eight slots and the x64 scale set has six, set in [`slots.json`](../../scripts/fleet-ci/coordinator/slots.json). A slot opens only when a provider has room for the whole guest. Each guest requests four vCPUs, 8 GiB, direct networking, a 15-minute admission deadline, and a 59-minute runtime.

Run `fabric ci doctor .github/workflows/ci.yml --job benchmark-harness` before changing a job. It reads local YAML and flags long or dynamic timeouts, Docker actions and services, write permissions, Tailscale enrollment and artifact transfers between jobs. Exit 1 means review the findings. Exit 2 means the input needs fixing. It cannot inspect shell commands, follow composite actions, authorize a workflow or check live capacity.

Keep the usual checkout and test steps. GitHub still owns logs, artifacts and cancellation. The listener starts before checkout. No project code runs on the submitter. Runner selection does not install dependencies or apply `fabric.ts`. Run the project's ordinary install and test commands inside the guest. Keep jobs that need a Docker daemon, another VM or hosted-only OIDC on their current runners.

## Fabric pull requests

The [workflow](../../.github/workflows/unkernel.yml) uses the GitHub scale set label for the selected architecture. A short job named `route` allocates one available slot per Linux job in the order below. It runs on the [trusted Mac](#build-the-macos-helper-on-a-trusted-mac) when one is online, so a full hosted queue does not hold up jobs that have a Fabric slot. Portable jobs use either architecture. The kernel job reads a fresh capacity snapshot to route the two smoke jobs.

| Same-repository PR work | Fabric preference | Hosted fallback |
| --- | --- | --- |
| Checks, including TypeScript and Go race tests | `fabric-jit-x64`, then `fabric-jit-arm64` | x64 |
| Linux helpers | `fabric-jit-arm64` | ARM64 |
| Fleet tests, including Span and Bazel | `fabric-jit-arm64`, then `fabric-jit-x64` | ARM64 |
| Restore warm kernel and image caches | `fabric-jit-arm64`, then `fabric-jit-x64` | ARM64 |
| ARM64 smoke | `fabric-jit-arm64` | ARM64 |
| x64 smoke, Chromium and demos | `fabric-jit-x64` | x64 |
| Runner selection | `fabric-macos-arm64` | x64 |
| macOS helper | `fabric-macos-arm64` | `macos-26` |

Cold ARM64 and Wasm builds use hosted ARM64. If x86 is also cold, that job installs pinned binfmt support for the x86 build. A lone x86 miss uses hosted x64. Each [native image](../../.github/actions/pr-image/action.yml) has its own exact cache key, source and payload verification, and artifact. A cache eviction between lookup and restore fails the guest job with a rerun instruction.

The Linux jobs run whether or not the macOS helper builds. Missing routing outputs select the hosted defaults. The kernel job computes the Wasm cache key from its own checkout. Each native image step runs even if an earlier build fails. Both smoke jobs run whenever the Wasm pair was uploaded successfully. A failed build still fails the gate.

The [Wasm kernel key](../../scripts/fleet-ci/kernel-inputs.mjs) covers the vendored source, build scripts, and the locked `unkernel` package that supplies the guest files. Updating an unrelated npm dependency leaves that key unchanged. When the key matches the [checked-in kernels](../../.github/kernel/inputs), CI unpacks both files and verifies their checksums. Otherwise it looks for an exact cache hit before it builds them.

Main pushes and dispatches can use either architecture for the fleet job. The other jobs keep their hosted routes, including image builds and preview signing. Test KVM, RDMA and two-machine paths on capable hardware separately.

The coordinator publishes the two free counts and the time of the oldest positive capacity measurement in milliseconds to `FABRIC_RUNNER_CAPACITY` in the `fabric-ci-routing` environment. It refreshes once a minute and withdraws capacity when the coordinator stops or a pool loses health. It retries a failed update once after five seconds, tries up to three times to withdraw capacity when it stops, and logs the GitHub CLI error. Missing, invalid, future, and three-minute-old snapshots select hosted runners. When a pool has no free slot, a job may still wait for one. The coordinator publishes each pool's places to `FABRIC_RUNNER_PLACES` in the same format, with the same freshness rules: one for each free slot and one behind each CI guest a provider has admitted. Slots taken by other work on the fleet add no places, because that work can run for hours. Routing subtracts the jobs already waiting at GitHub, and leaves room for earlier runs whose jobs are not listed yet. If it cannot read them, it uses free slots only. Routing happens before GitHub queues the job, and a job sent to a hosted runner cannot move later. If capacity disappears after selection, check its GitHub and Fabric state before cancelling and starting a fresh workflow run. [Routing code](../../scripts/fleet-ci/routing.mjs)

## Prepare the submitter

1. Build the runner image for each native architecture from a trusted checkout. Record each image's ID and architecture on the submitting machine. If needed, transfer the images with `docker save` and `docker load`. [Runner image](../../scripts/fleet-ci/Dockerfile)

   The image holds the Alpine guest that the locked `unkernel` package would download, in `UNKERNEL_CACHE_DIR`. The build fails if `package-lock.json` locks another version. After such an update, change `UNKERNEL_VERSION` and both digests in the recipe, then rebuild and repin both images. Hosted runners keep the same files in an Actions cache.

   The image also holds what jobs would otherwise download each time: the exact Go that `go.mod` names, the archives of the Go modules, the locked npm packages and, on x64, headless Chromium. A job whose lockfiles moved on downloads the difference, so an older image still works. Rebuild it when those downloads grow. The build pins the digest of Chromium's files, so it fails after a Playwright update until you check the new browser and replace `CHROMIUM_FILES_SHA256` with the digest from the error. Always build from `main`, because every job trusts what the image holds. A pull request's lockfile must not decide it.

   ```sh
   docker build --build-context repository=. -t fabric-ci:arm64 scripts/fleet-ci
   docker image inspect --format '{{.Id}} {{.Architecture}}' fabric-ci:arm64
   ```

2. Install the GitHub CLI and Fabric CLI on the trusted Linux submitter. Use its existing Fabric enrollment. Check that providers report native Linux, direct guest networking, and enough capacity for a whole guest. Keep an absolute `PATH` and `FABRIC_HOME` in the private mode 0600 file `~/.config/fabric-ci.env`. Give the service user's stored GitHub CLI credential access to manage repository scale sets and set the environment's variable. Keep the `fabric-ci-routing` environment free of secrets and protection rules.

3. Create `~/.config/fabric-ci-jit.json` with mode 0600. Set `repository` and replace each `image` with its local Docker image ID. Omit `setId` on first provision or supply the positive ID of an existing matching set. Provision checks pinned IDs and creates missing sets in the default group. Each set must have just its own label and runner updates disabled.

   ```json
   {
     "repository": "ScriptedAlchemy/fabric",
     "arm64": { "image": "sha256:ARM64_IMAGE_ID" },
     "x64": { "image": "sha256:X64_IMAGE_ID" }
   }
   ```

4. Build on a trusted machine with Go 1.27.5 or later. Use `GOARCH=amd64` for an x64 submitter.

   ```sh
   CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go -C scripts/fleet-ci/coordinator build -trimpath -mod=readonly -o "$PWD/fabric-ci-coordinator" .
   ```

5. Copy the binary and both unit files to the submitter. From the directory containing those files, provision as the service user with the same `PATH`, `HOME`, and `FABRIC_HOME` the units use. Provision saves the verified set IDs into the private configuration. Start only the coordinator service.

   ```sh
   install -d -m 700 ~/.local/share/fabric-ci ~/.config/systemd/user
   install -m 700 fabric-ci-coordinator ~/.local/share/fabric-ci/
   ~/.local/share/fabric-ci/fabric-ci-coordinator provision
   install -m 644 fabric-jit-coordinator.service fabric-jit@.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now fabric-jit-coordinator.service
   ```

The executable also accepts `serve` and `worker INSTANCE`. The coordinator calls `worker` via systemd for `arm64-1` through `arm64-4` and `x64-1` through `x64-2`. Use systemd to operate the coordinator so it inherits the trusted working directory and environment.

## Run jobs on a live Span

`fabric-ci-coordinator live` keeps one Span open for each architecture and starts single-use runners on it as placed processes. It replaces the slots above once every job type has passed on it. Until then nothing in the workflow reads its signal. It has scale sets of its own, `fabric-live-arm64` and `fabric-live-x64`, so both can run in one repository.

- **No slots.** The dispatcher takes as many jobs as can start now and leaves the rest with GitHub. It writes down each job GitHub offers, so one that arrives while no Span is open is taken later. It starts a runner while a member has room for one: 4 idle CPUs, and 8 GiB available beyond a 4 GiB reserve. The member's own kernel and its machine's provider both measure this, and the lower reading counts, so other guests on the machine take room too. A machine that is paused or under pressure takes no new runner. A new runner counts in full for its first minute. It runs on the member with the most room.
- **Origin.** The origin is a guest with 2 vCPUs and 2 GiB that runs no jobs. It needs a provider of its own, so enroll a second one on a machine of that architecture.
- **Losses.** When the origin is lost, the dispatcher opens another Span at once and then waits longer after each failure, up to 10 minutes. A lost runner's job is never run again. Until GitHub confirms that it let go of the runner, the job counts as running. Its registration is removed as soon as GitHub ends the job.
- **Failed starts.** A member whose runner ends within 30 seconds without success gets no other for a minute, then one at a time after pauses that double up to 15 minutes. The same holds for every member while GitHub refuses registrations.
- **Damaged state.** A runner or Span file that cannot be read is renamed to `NAME.json.bad` and logged. The dispatcher rebuilds what it needs from the name and from the Spans, and goes on.
- **Restarts.** Each Span belongs to a holder process that outlives the dispatcher, also through `systemctl --user restart`. A restarted dispatcher finds its Spans and runners under `~/.local/share/fabric-ci/live-state`.
- **Replacement.** The dispatcher opens the next Span when its configuration or its own Span code changes, after 6.5 hours, or when a missing member has returned. New jobs go to the next Span once it is ready. The old one ends with its last job, or after 60 minutes. Members need a provider that allows 8-hour jobs. The next guest is admitted only while its full size is free beside the old one, so leave that much room when you choose `memoryMiB`. If it never fits, the old Span stops taking jobs an hour before the limit and the signal goes down until the next one opens.
- **Slow disks.** Neither the dispatcher nor the origin needs a particular machine. Any enrolled Linux host will do, but choose one whose disk is not busy, such as gx10-dd3d or gx10-6a8d for ARM64 and ubuntu-main for x64. A slow state write delays only the next start. A runner's own output stays in memory, and its last 2,000 characters are logged if it fails.

Set `~/.config/fabric-ci-live.json`, mode 0600. Leave out an architecture to run without it. `fabric` and `home` choose the build and enrollment that open the Span, so an update changes them and restarts the service.

```json
{
  "repository": "ScriptedAlchemy/fabric",
  "arm64": {
    "image": "sha256:ARM64_IMAGE_ID", "fabric": "/opt/fabric/bin/fabric", "home": "/home/ci/.fabric",
    "origin": "gx10-dd3d-origin", "members": ["acer", "gx10-6a8d", "gx10-dd3d"], "cpus": 20, "memoryMiB": 98304
  }
}
```

Run `fabric-ci-coordinator provision-live` once. It finds or creates each scale set and saves its `setId` in this file. Then install [the service](../../scripts/fleet-ci/fabric-ci-live.service) beside the coordinator binary. `systemctl --user stop fabric-ci-live` stops the dispatcher and leaves its Spans and jobs running. To end them too, run `pkill -f 'fabric-ci-coordinator span '` afterwards.

The dispatcher publishes one signal to `FABRIC_LIVE_SPAN` in the `fabric-ci-routing` environment every minute and on each change: `{"at": MILLISECONDS, "up": true}`. It is up while every configured Span can start jobs. It goes down when a Span is gone, when no member has had room for 5 minutes, or when queued jobs have seen no start for 5 minutes. A start brings it back. A GitHub failure shorter than 2 minutes does not change it. A run checks it once and uses GitHub's runners if it is down, missing, or more than three minutes old.

A job cannot change its label once it is queued. Jobs that were queued before the signal went down start when their Span works again. If a pool has been unable to start jobs for 45 minutes, the dispatcher cancels the runs with a job queued for it that long, so they fail in sight. Start those runs again to use GitHub's runners. If the dispatcher itself is stopped, cancel them yourself. GitHub ends queued jobs after a day.

## Build the macOS helper on a trusted Mac

Fabric guests run Linux, and the Apple Virtualization helper needs Apple's compiler and `codesign`. A same-repository pull request therefore builds it directly on a trusted Apple silicon Mac, outside a Fabric guest. The same runner takes the `route` job. Main pushes, dispatches and forks use hosted macOS, so signed previews never contain a binary from this Mac.

Install Xcode, and Node.js 26, the GitHub CLI and `zstd` with Homebrew. Sign in to `gh` as a repository administrator. From a trusted checkout, run:

```sh
node scripts/fleet-ci/mac-runner.mjs install
```

This verifies the pinned Actions runner, Node.js and Go, adds the archives of the Go modules, copies it with the service files to `~/.local/share/fabric-ci-mac`, and starts the `com.fabric.ci-mac` LaunchAgent. Before it touches a running service, the install starts one trial runner with the new files under a label no workflow uses. If that runner does not reach "Listening for Jobs" within a minute, the install fails and the old service keeps running. Run it again to update the service, when no job is running, because it restarts the runners on this Mac. `mac-runner.mjs check` runs only the trial. The agent keeps three single-use runners registered by default, so three jobs can run at once. Each has its own directory under `/Users/Shared/fabric-ci-mac`, which the agent deletes after the job. While GitHub reports any of them online, the repository variable `FABRIC_MAC_RUNNER` holds its label. The agent deletes the variable when it stops or loses them all, and new runs then use hosted runners. If the Mac loses power or its network, delete the variable yourself. Further jobs queue for the next free runner.

The same agent can run jobs on other Macs that accept its SSH key without a prompt. Each needs Xcode and `zstd` from Homebrew, and no GitHub login or service of its own. Give the number of jobs on this Mac, then on each other one:

```sh
node scripts/fleet-ci/mac-runner.mjs install 1 other-mac=3
```

A later `install` without counts keeps them. The install copies the runner to each Mac over SSH and requires a trial runner there to listen, so it fails if one is unreachable. For each job, the agent sends that Mac one single-use registration. A Mac on battery takes no new job. An idle runner there stops when the Mac switches to battery or has not heard from the agent for a minute. A running job finishes in both cases, and the Mac does not go to sleep from idleness meanwhile. Closing a laptop's lid can still put it to sleep during a job. Keep at least one job on a Mac that is always awake, so that a queued job always has a runner to wait for.

The [job hook](../../scripts/fleet-ci/hook.mjs) accepts only the `route` and `mac-helper` jobs of a same-repository pull request. A [sandbox profile](../../scripts/fleet-ci/mac-runner.sb) limits writes to the job directory. It blocks the owner's home directory, other volumes, the keychain, local services and other processes, including the other jobs: a job cannot read their files, arguments or environment, or signal them. The job runs as the same macOS user and can reach the local network, so this boundary is weaker than a guest's. Give branch write access only to people you would let run code on that Mac.

```sh
tail -f ~/Library/Logs/fabric-ci-mac.log
launchctl bootout gui/$(id -u)/com.fabric.ci-mac
```

The second command stops the service and returns new runs to hosted runners. Cancel and restart a run that is already waiting for the Mac.

## Check a rollout and recover jobs

Use the unique runner name from GitHub Actions to match a workflow run to its Fabric job ID in the journal. GitHub can report request ID `0` for several jobs and deliver start events after a short job finishes. Check current worker state before restarting the coordinator during a rollout test.

```sh
journalctl --user -u fabric-jit-coordinator.service -u 'fabric-jit@*.service' --since '1 hour ago'
systemctl --user list-units 'fabric-jit@*.service'
```

Use `fabric inspect JOB_ID` to check the guest outcome and GitHub Actions to check the workflow outcome. Before cutover, verify overlapping jobs on the same label, distinct Fabric job IDs, both architectures, coordinator restart with active jobs, and a return to zero active worker units.

To stop new Fabric routing, stop `fabric-jit-coordinator.service`. The worker units continue running. Confirm `FABRIC_RUNNER_CAPACITY` and `FABRIC_RUNNER_PLACES` each contain two zeros in GitHub or remove the variables if the final publish failed. Start a fresh workflow run to use hosted capacity. Inspect queued and active jobs in GitHub before cancelling or starting a replacement. During migration, keep the previous service definitions, registrations, labels and workflow revision until the new scale sets pass the rollout check. Drain jobs assigned to `fabric-fleet`, `fabric-linux`, `fabric-linux-arm64` or `fabric-linux-x64` in this repository before disabling their services and the old availability timer. If you revert the workflow, restore the matching publisher and confirm its `FABRIC_IDLE_RUNNERS` snapshot before resuming routing.

Keep `~/.local/share/fabric-ci/jit-state` private and preserve its slot markers across restarts. A kernel or CLI exit can leave a remote guest running. When the worker disappears, the coordinator charges its slot until Fabric confirms settlement or 74 minutes have passed since the coordinator observed the inactive worker. It frees the slot once a provider reports that it killed the guest, or two minutes after Fabric records the job as lost, for example when its provider restarted. No guest outlives its provider or a closed session. A job that GitHub still counts as running on a dead runner gets no replacement guest. Restarting the coordinator restarts that observation window. Once GitHub reports zero assigned jobs for the scale set, the coordinator can start later jobs in other free slots during the hold. After a reconnect, it waits for a fresh zero count before treating the held slot this way.

The coordinator leaves a possibly used registration to GitHub. It removes a leftover registration after a confirmed guest exit or failed setup only when its name, scale set, and known ID still match. Leave active worker units running while changing the coordinator binary or restarting its service.

## Verify the job boundary

Keep the repository approval policy set to require approval for all outside contributors. The guest hook checks the workflow and event before the first job step. It admits same-repository pull requests and main pushes or dispatches. A fork that changes its runner request can consume a guest before the hook refuses the job. [Repository approval policy](https://github.com/ScriptedAlchemy/fabric/settings/actions) · [Event hook](../../scripts/fleet-ci/hook.mjs)

The trusted worker verifies GitHub's JIT envelope and sends three private registration files through Fabric stdin. The guest launcher uses a private ext4 work disk and drops privileges before starting the pinned listener. The job hook deletes the credential files before checkout. Check for `no_new_privs`, a nonroot UID, the private work disk, and the absence of the credential files and Docker socket in a rollout job. The launcher gives each VM a machine ID derived from that boot and a limit of 65,536 open files. Providers in one guest share its identity. Both images can build the static ARM64 Span shims. The idle listener retires after five minutes. [Guest launcher](../../scripts/fleet-ci/start.sh) · [Listener](../../scripts/fleet-ci/listen.sh) · [Job hook](../../scripts/fleet-ci/job-started.sh)

Keep branch write access restricted to trusted contributors. The runner needs outbound access to GitHub and package registries. The guest blocks routes to private IPv4 ranges and disables IPv6 on its interface. Direct networking uses the provider's network and resolver. Keep provider workspaces, Fabric credentials, and the host Docker socket out of CI guests.

## Pilot one manual job in a second repository

This pilot uses dedicated registrations on the trusted submitter. A job with `runs-on: fabric-linux` uses either idle registration. Pin a job and consumers of its native artifacts to `fabric-linux-arm64` or `fabric-linux-x64` when needed. Each idle listener reserves four vCPUs and 8 GiB until it receives a job or reaches the five-minute idle limit. The [pilot service](../../scripts/fleet-ci/fabric-pr@.service) starts a new listener five seconds after a clean exit. If Fabric is down or the submitter exits with an error, the pilot waits another 55 seconds before it retries. An explicit `systemctl --user stop` skips that wait. If another process holds the registration lock, the unit retries every five seconds. Keep the two registrations scoped to the second repository. For TraceDecay, its base-branch runner policy must approve the exact manual workflow before that workflow lands. Regular CI, fork checks and releases stay hosted.

1. Build on each native architecture from the reviewed Fabric revision. Set `arch=amd64` on x64 and `arch=arm64` on ARM64. Use the full, case-sensitive workflow reference and job ID. The image stores this policy outside the checkout. A missing or unreadable policy fails closed.

   ```sh
   policy='ScriptedAlchemy/tracedecay/.github/workflows/fabric-pilot.yml@refs/heads/master#benchmark-harness'
   docker build --build-context repository=. --build-arg RUNNER_POLICY="$policy" -t "tracedecay-ci:$arch" scripts/fleet-ci
   docker image inspect --format '{{.Id}} {{.Architecture}}' "tracedecay-ci:$arch"
   ```

2. Load both images on the submitter. Verify each image ID and architecture there. Register `tracedecay-x64` and `tracedecay-arm64` in separate private directories under `~/.local/share/fabric-ci/` named after each registration. Give both the custom label `fabric-linux`. Use `--no-default-labels` and add `fabric-linux-x64` or `fabric-linux-arm64` respectively. Create a private `NAME.env` next to each directory using its registration name. Set `IMAGE=sha256:…` and `PLATFORM=arm64` or `PLATFORM=amd64`. Keep the host listeners stopped. Install util-linux for `flock`, the shared environment file described above and the [pilot submitter](../../scripts/fleet-ci/submit.sh).

   ```sh
   install -m 755 scripts/fleet-ci/submit.sh ~/.local/share/fabric-ci/
   install -m 644 scripts/fleet-ci/fabric-pr@.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   ```

3. Start one unit at a time with `systemctl --user enable --now fabric-pr@tracedecay-x64` or `systemctl --user enable --now fabric-pr@tracedecay-arm64`. Dispatch **Fabric Linux harness** on `master` twice on each architecture. Check the Actions runner name and result, then match the unit journal to `fabric explain JOB` for the provider, image transfer or cache hit and guest exit. Confirm a new workspace each time. After verification, enable both units together.
4. Verify cancellation and an empty pool separately. The 15-minute Fabric admission deadline limits each listener submission. A single-label Actions job can still queue while both listeners are offline. Cancel queued work in Actions. Check the Actions result and Fabric exit before another dispatch. Preserve `.fabric-report` and `.fabric-hold` after an uncertain exit. The submitter holds that registration for the full 59-minute guest lifetime starting at the next activation. Never resubmit work that might have started. Hosted fallback requires a routing decision before assignment, as in Fabric's PR workflow.

To update a running pilot, replace `submit.sh` and the unit file in that order. Run `systemctl --user daemon-reload` and let the listeners finish. A restart can cancel an assigned job and leave the registration on hold for 59 minutes. The new restart delay applies at the next exit. The next invocation uses the new script. Check the unit journal for a new listener within seconds of a clean exit.

To roll back, disable the manual workflow, drain assigned work, then run `systemctl --user disable --now fabric-pr@tracedecay-x64 fabric-pr@tracedecay-arm64`. Remove only those two registrations from TraceDecay after confirming both guests exited. Fabric's own listeners and the hosted harness continue independently.
