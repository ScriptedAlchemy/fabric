# Run Linux CI on live Spans

The Fabric CI dispatcher keeps one Span open for each architecture. Each member is one long-lived guest on one machine. When GitHub assigns work to a repository runner scale set, the dispatcher starts a single-use runner in a member that has room. Each runner is a [`fabric-job`](../../native/span/README.md) with its own user and process namespaces, network address, files, eight cores to plan its work for and an 8 GiB memory limit. No slot or memory is held for a job that is not running.

Run `fabric ci doctor .github/workflows/ci.yml --job benchmark-harness` before changing a job. It reads local YAML and flags long or dynamic timeouts, Docker actions and services, write permissions, Tailscale enrollment and artifact transfers between jobs. Exit 1 means review the findings. Exit 2 means the input needs fixing. It cannot inspect shell commands, follow composite actions, authorize a workflow or check live capacity.

Keep the usual checkout and test steps. GitHub still owns logs, artifacts and cancellation. The listener starts before checkout. No project code runs on the submitter. Runner selection does not install dependencies or apply `fabric.ts`. Run the project's ordinary install and test commands inside the job. Keep jobs that need a Docker daemon, another VM or hosted-only OIDC on their current runners.

## Fabric pull requests

The [workflow](../../.github/workflows/unkernel.yml) sends every job to a Fabric runner by its label, for pull requests and for `main` alike. When no machine has room, a job waits.

While the ARM64 machines are taken by other work, send their jobs to GitHub's runners instead. The variable applies to the jobs of every later run, for `main` as well. Delete it to return.

```sh
gh variable set ARM64_RUNNER --body ubuntu-24.04-arm
gh variable delete ARM64_RUNNER
```

A GitHub runner has no KVM, so native guest tests are skipped there, as on Fabric's own runners. The [setup step](../../.github/actions/hosted-tools/action.yml) installs the tools that Fabric's runner image already holds.

| Work | Runner |
| --- | --- |
| Checks, including TypeScript and Go race tests | `fabric-live-x64` |
| x64 smoke, Chromium and demos | `fabric-live-x64` |
| ARM64 smoke, and the Span and Bazel race tests | `fabric-live-arm64` |
| Linux helpers | `fabric-live-arm64` |
| The `arm64` and `arm64-64k` guest images, in one job | `fabric-live-arm64` |
| Stored Wasm kernels, and the `x86_64` guest image | `fabric-live-x64` |
| Wasm kernels built from source | `fabric-live-arm64` |
| Signed preview on `main` | `fabric-live-x64` |
| macOS helper | `fabric-macos-arm64`, or `fabric-macos-arm64-main` for `main` |

A guest image without a cached result is built in its job. A job has no Docker, so [`buildah`](../../native/vm-image/container-build.sh) builds the same recipes there. `buildah` calls `newuidmap` first, which a job may not use, and logs that it falls back to a single mapping. That is expected.

The `kernel` job only restores the Wasm kernels. When neither `.github/kernel` nor the cache holds the pair for their sources, the `kernel-build` job builds them the same way. That takes about 15 minutes on ARM64, most of it for LLVM's linker. On x64 it does not finish within a job's 35 minutes.

A pull request from a fork starts no job, because its code must not run on these machines.

Each [native image](../../.github/actions/pr-image/action.yml) has its own exact cache key, source and payload verification, and artifact. The kernel job computes the Wasm cache key from its own checkout. Each image has a job of its own. Both smoke jobs run whenever the Wasm pair was uploaded successfully. A failed build still fails the gate.

The [Wasm kernel key](../../scripts/fleet-ci/kernel-inputs.mjs) covers the vendored source, build scripts, and the locked `unkernel` package that supplies the guest files. Updating an unrelated npm dependency leaves that key unchanged. When the key matches the [checked-in kernels](../../.github/kernel/inputs), CI unpacks both files and verifies their checksums. Otherwise it looks for an exact cache hit before it builds them.

Test KVM, RDMA and two-machine paths on capable hardware separately.

The dispatcher publishes whether it takes jobs to `FABRIC_LIVE_SPAN` in the `fabric-ci-routing` environment every minute and on each change: `{"at": MILLISECONDS, "up": true}`. The workflow does not read it. Use it to see whether the Spans work.

## Prepare the submitter

1. Build the runner image for each native architecture from a trusted checkout. Record each image's ID and architecture on the submitting machine. If needed, transfer the images with `docker save` and `docker load`. [Runner image](../../scripts/fleet-ci/Dockerfile)

   The image holds the Alpine guest that the locked `unkernel` package would download, in `UNKERNEL_CACHE_DIR`. The build fails if `package-lock.json` locks another version. After such an update, change `UNKERNEL_VERSION` and both digests in the recipe, then rebuild and repin both images. Hosted runners keep the same files in an Actions cache.

   The image also holds what jobs would otherwise download each time: the exact Go that `go.mod` names, the archives of the Go modules, the locked npm packages and, on x64, headless Chromium. A job whose lockfiles moved on downloads the difference, so an older image still works. Rebuild it when those downloads grow. The build pins the digest of Chromium's files, so it fails after a Playwright update until you check the new browser and replace `CHROMIUM_FILES_SHA256` with the digest from the error. Always build from `main`, because every job trusts what the image holds. A pull request's lockfile must not decide it.

   ```sh
   docker build --build-context repository=. -t fabric-ci:arm64 scripts/fleet-ci
   docker image inspect --format '{{.Id}} {{.Architecture}}' fabric-ci:arm64
   ```

2. Install the GitHub CLI and Fabric CLI on the trusted Linux submitter. Use its existing Fabric enrollment. Check that providers report native Linux, direct guest networking, and enough capacity for a whole guest. Keep an absolute `PATH` and `FABRIC_HOME` in the private mode 0600 file `~/.config/fabric-ci.env`. Give the service user's stored GitHub CLI credential access to manage repository scale sets and set the environment's variable. Keep the `fabric-ci-routing` environment free of secrets and protection rules.

3. Enroll a second, small provider on one machine of each architecture for the Span's origin. Give it room for two guests of 2 GiB, `--allow-guest-network` and `--max-runtime 8h`. The members' providers need the last two as well.

4. Create `~/.config/fabric-ci-live.json` with mode 0600. Leave out an architecture to run without it. `fabric` and `home` choose the build and enrollment that open the Span, so an update changes them and restarts the service. The next Span opens beside the old one, so choose `memoryMiB` to fit twice.

   ```json
   {
     "repository": "ScriptedAlchemy/fabric",
     "arm64": {
       "image": "sha256:ARM64_IMAGE_ID", "fabric": "/opt/fabric/bin/fabric", "home": "/home/ci/.fabric",
       "origin": "gx10-dd3d-origin", "members": ["acer", "gx10-6a8d", "gx10-dd3d"], "cpus": 10, "memoryMiB": 32768
     }
   }
   ```

5. Build on a trusted machine with Go 1.27.5 or later. Use `GOARCH=amd64` for an x64 submitter.

   ```sh
   CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go -C scripts/fleet-ci/coordinator build -trimpath -mod=readonly -o "$PWD/fabric-ci-coordinator" .
   ```

6. Copy the binary and [the service](../../scripts/fleet-ci/fabric-ci-live.service) to the submitter. Provision once as the service user, with the same `PATH`, `HOME` and `FABRIC_HOME` the unit uses. It finds or creates each scale set in the default group and saves its `setId` in the configuration. Each set must have just its own label and runner updates disabled.

   ```sh
   install -d -m 700 ~/.local/share/fabric-ci ~/.config/systemd/user
   install -m 700 fabric-ci-coordinator ~/.local/share/fabric-ci/
   ~/.local/share/fabric-ci/fabric-ci-coordinator provision
   install -m 644 fabric-ci-live.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now fabric-ci-live.service
   ```

## How the live Spans run

- **No slots.** The dispatcher takes as many jobs as can start now and leaves the rest with GitHub. It writes down each job GitHub offers, so one that arrives while no Span is open is taken later. GitHub picks which waiting job a runner gets. The dispatcher learns it once the job has started, and logs it. A short one (`image`, `kernel`, `linux-helpers`) then gives its claim on eight cores back. It starts a runner while a member has room for one: 8 idle CPUs, as many as one job may use, that no running job has a claim to, and 8 GiB available beyond a 4 GiB reserve. The member's own kernel and its machine's provider both measure this, and the lower reading counts, so other guests on the machine take room too. A CPU that waits for the disk is not idle, and a member whose CPUs spend more than an eighth of their time so takes no new runner. Neither does a machine that is paused or under pressure. A new runner counts in full for its first three minutes, because its tests start late. It runs on the member with the most room.
- **Origin.** The origin is a guest with 2 vCPUs and 2 GiB that runs no jobs. It needs a provider of its own, so enroll a second one on a machine of that architecture.
- **Losses.** When the origin is lost, the dispatcher opens another Span at once and then waits longer after each failure, up to 10 minutes. A lost runner's job is never run again. Until GitHub confirms that it let go of the runner, the job counts as running. Its registration is removed as soon as GitHub ends the job.
- **Failed starts.** A member whose runner ends within 30 seconds without success gets no other for a minute, then one at a time after pauses that double up to 15 minutes. The same holds for every member while GitHub refuses registrations.
- **Damaged state.** A runner or Span file that cannot be read is renamed to `NAME.json.bad` and logged. The dispatcher rebuilds what it needs from the name and from the Spans, and goes on.
- **Restarts.** Each Span belongs to a holder process that outlives the dispatcher, also through `systemctl --user restart`. A restarted dispatcher finds its Spans and runners under `~/.local/share/fabric-ci/live-state`.
- **Members.** A Span opens on the configured machines that have memory for its guest at that moment, so one full machine does not keep the others closed. List every machine that may take part.
- **Replacement.** The dispatcher opens the next Span when its configuration or its own Span code changes, after 6.5 hours, or when more machines have room than the current one uses. New jobs go to the next Span once it is ready. The old one ends with its last job, or after 60 minutes. Members need a provider that allows 8-hour jobs. The next guest is admitted only while its full size is free beside the old one, so leave that much room when you choose `memoryMiB`. If it does not fit within five minutes after a configuration change, the old Span stops taking jobs and makes room as they end, because a Fabric update ends its guests within the hour. Otherwise the old Span stops taking jobs an hour before the limit. Either way the signal goes down until the next one opens.
- **Slow disks.** Neither the dispatcher nor the origin needs a particular machine. Any enrolled Linux host will do, but choose one whose disk is not busy, such as gx10-dd3d or gx10-6a8d for ARM64 and ubuntu-main for x64. A slow state write delays only the next start. A runner's own output stays in memory, and its last 2,000 characters are logged if it fails.

`systemctl --user stop fabric-ci-live` stops the dispatcher and leaves its Spans and jobs running. To end them too, run `pkill -f 'fabric-ci-coordinator span '` afterwards.

The signal is up while every configured Span can start jobs. It goes down when a Span is gone, when no member has had room for 5 minutes, or when queued jobs have seen no start for 5 minutes. A start brings it back. A GitHub failure shorter than 2 minutes does not change it.

Jobs that wait start when their Span works again. If a pool has been unable to start jobs for 45 minutes, the dispatcher cancels the runs with a job queued for it that long, so they fail in sight. Start those runs again once the Span works. If the dispatcher itself is stopped, cancel them yourself. GitHub ends queued jobs after a day.

## Install the runner's tools without a runner image

[`setup.sh`](../../scripts/fleet-ci/setup.sh) installs the runner image's tools on a public Node.js image. It is the start of replacing the runner image. No runner uses it yet.

The script names its base image. It pins that image, a Debian snapshot, Go, the Actions runner and the `unkernel` guest images by digest. It reads no other file. After a new base image, set `snapshot` and its three index digests to the snapshot that image was built from. The script stops with that snapshot's name if they differ. npm packages, Go modules and Chromium follow the lockfiles, so jobs download them.

After a change, run the check for both architectures. It needs a host with KVM, Docker, and Go or Docker to build the launcher:

```sh
FABRIC_WORK_DISK_MIB=24576 node scripts/fleet-ci/setup-check.mjs arm64
```

It installs the tools in a guest with [`fabric-job`](../../native/span/README.md) and then runs the steps of the Linux CI jobs on the committed tree, as the user `runner`. Each step prints a line that starts with `STEP`, with its exit status, its time and the bytes the job received. The check fails if any step does. Use `amd64` on an x64 host. Options after the architecture go to `fabric run`.

## Build the macOS helper on a trusted Mac

Fabric guests run Linux, and the Apple Virtualization helper needs Apple's compiler and `codesign`. CI therefore builds it directly on a trusted Apple silicon Mac, outside a Fabric guest. Signed previews contain that build.

Install Xcode, and Node.js 26, the GitHub CLI and `zstd` with Homebrew. Sign in to `gh` as a repository administrator. From a trusted checkout, run:

```sh
node scripts/fleet-ci/mac-runner.mjs install
```

This verifies the pinned Actions runner, Node.js and Go, adds the archives of the Go modules, copies it with the service files to `~/.local/share/fabric-ci-mac`, and starts the `com.fabric.ci-mac` LaunchAgent. Before it touches a running service, the install starts one trial runner with the new files under a label no workflow uses. If that runner does not reach "Listening for Jobs" within a minute, the install fails and the old service keeps running. Run it again to update the service, when no job is running, because it restarts the runners on this Mac. `mac-runner.mjs check` runs only the trial. The agent keeps three single-use runners registered by default, so three jobs can run at once. Each has its own directory under `/Users/Shared/fabric-ci-mac`, which the agent deletes after the job. Further jobs wait for the next free runner, or until the Mac is back.

The same agent can run pull request jobs on other Macs that accept its SSH key without a prompt. Each needs Xcode and `zstd` from Homebrew, and no GitHub login or service of its own. Give the number of jobs on this Mac, then on each other one:

```sh
node scripts/fleet-ci/mac-runner.mjs install 1 other-mac=3
```

A later `install` without counts keeps them. The install copies the runner to each Mac over SSH and requires a trial runner there to listen, so it fails if one is unreachable. For each job, the agent sends that Mac one single-use registration. A Mac on battery takes no new job. An idle runner there stops when the Mac switches to battery or has not heard from the agent for a minute. A running job finishes in both cases, and the Mac does not go to sleep from idleness meanwhile. Closing a laptop's lid can still put it to sleep during a job. Only this Mac builds `main`, whose helper goes into the signed previews, so an install keeps at least one job here.

The [job hook](../../scripts/fleet-ci/hook.mjs) accepts only the `mac-helper` job of `main` and same-repository pull requests. A [sandbox profile](../../scripts/fleet-ci/mac-runner.sb) limits writes to the job directory. It blocks the owner's home directory, other volumes, the keychain, local services and other processes, including the other jobs: a job cannot read their files, arguments or environment, or signal them. The job runs as the same macOS user and can reach the local network, so this boundary is weaker than a guest's. Give branch write access only to people you would let run code on that Mac.

```sh
tail -f ~/Library/Logs/fabric-ci-mac.log
launchctl bootout gui/$(id -u)/com.fabric.ci-mac
```

The second command stops the service. Runs then wait for the Mac until it starts again.

## Check a rollout and recover jobs

The dispatcher logs each runner's GitHub name with the member and Span it was sent to. Match that name to the runner in GitHub Actions.

```sh
journalctl --user -u fabric-ci-live.service --since '1 hour ago'
```

To stop taking work, stop `fabric-ci-live.service`. Runners that have started keep running, and new jobs wait at GitHub until the service is back. GitHub ends queued jobs after a day.

Keep `~/.local/share/fabric-ci/live-state` private and preserve it across restarts. A restarted dispatcher finds its Spans and runners there. A runner whose job may have started is never replaced. The dispatcher removes a leftover registration only when its name, scale set and known ID still match, and only once GitHub has ended its job.

## Verify the job boundary

Keep the repository approval policy set to require approval for all outside contributors. The guest hook checks the workflow and event before the first job step. It admits same-repository pull requests and main pushes or dispatches. A fork that changes its runner request can start a runner before the hook refuses the job. [Repository approval policy](https://github.com/ScriptedAlchemy/fabric/settings/actions) · [Event hook](../../scripts/fleet-ci/hook.mjs)

The dispatcher verifies GitHub's registration envelope and sends three private files to the runner's stdin. `fabric-job` gives the runner its own user namespace, process list, root filesystem, network address and work directory, so a job cannot see or signal another. The job hook deletes the credential files before checkout. Check for `no_new_privs`, a nonroot UID, an ext4 workspace, and the absence of the credential files and Docker socket in a rollout job. Jobs in one guest share its kernel and its machine ID. The idle listener retires after five minutes. [Job launcher](../../native/span/README.md) · [Listener](../../scripts/fleet-ci/listen.sh) · [Job hook](../../scripts/fleet-ci/job-started.sh)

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
