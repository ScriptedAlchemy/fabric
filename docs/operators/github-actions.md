# Run GitHub Actions on Fabric

Use `fabric actions` to give GitHub one disposable Linux runner per job. GitHub handles workflow scheduling, logs, cancellations and job results. Fabric boots the official runner in a native VM. With [Span](../span.md), one job gets two guests with a shared workspace. A workflow can send selected processes to the second guest.

This experiment uses GitHub's [runner scale set client](https://github.com/actions/scaleset) in public preview. It supports GitHub.com, shell steps and JavaScript actions. The [image](../../native/actions/Dockerfile) starts from GitHub's published [Actions runner container](https://github.com/actions/runner/blob/v2.339.1/images/Dockerfile) pinned by digest and adds Node.js 26 and npm. GitHub publishes separate [recipes for its hosted VM images](https://github.com/actions/runner-images). Labels like `ubuntu-24.04-arm` select hosted machines. A Fabric label selects the image configured on the controller. It has no Docker daemon for container actions, service containers or Docker builds.

## Set the trust boundary first

Treat the repository as public. Use dedicated, isolated providers and a private Fabric home. A runner label routes jobs. It cannot establish trust. Protect `main`, review changes to the workflow and test code, and keep fork PRs, untrusted checkouts and user-supplied commands off this pool.

By default, for a personal repository the controller accepts only `workflow_dispatch` requests for the configured repository and exact workflow on `refs/heads/main`. It declines missing or mismatched job metadata. Both example workflows also require the repository owner to start the job and any rerun. Never turn the approved file into a reusable workflow callable from untrusted code.

`--listen tailnet:42222` binds Fabric only to the host's current Tailscale IPv4 address, disables LAN announcements and fails at startup if Tailscale is unavailable. Use a dedicated CI tag with a grant for TCP 42222 between the enrolled machines. Confirm the grant in your live tailnet policy before starting. Fabric still authenticates peers with pinned keys. The controller makes outbound connections to GitHub. The Span job needs no webhook, Tailscale key or OIDC permission.

**Control guest egress separately.** Both providers must allow direct networking so the runner can reach GitHub. Guests can reach networks accessible to their hosts, including private services. Restrict access at the provider firewall to the [required GitHub endpoints](https://docs.github.com/en/actions/reference/runners/self-hosted-runners) and approved dependencies. Keep host credentials and sensitive services out of reach. Only trust providers that can see job data.

## Prepare a private fleet

Follow [provider setup](providers.md#enroll-a-second-machine) with the same source build on both ARM64 machines. Check `fabric doctor` for native VM support. Use a new `FABRIC_HOME` on each host and export it in every terminal, including the controller terminal.

```sh
export FABRIC_HOME="$HOME/.fabric-ci"
mkdir -m 700 "$FABRIC_HOME"
```

On the first machine, leave the seed running.

```sh
fabric up --fabric-name ci --name alpha --listen tailnet:42222 --max-runtime 8h --allow-guest-network
```

In another terminal on alpha, run `fabric invite --out ci.invite`. Transfer the one-use invite privately to beta. Run the following on beta and omit `--invite-file ci.invite` on subsequent starts.

```sh
fabric join --name beta --invite-file ci.invite --listen tailnet:42222 --max-runtime 8h --allow-guest-network
```

On alpha, check `fabric ls` for two ready providers. From the checkout root, use Go 1.27.3 or newer and Docker to install the optional controller and build the [runner image](../../native/actions/Dockerfile).

```sh
mkdir -p -m 700 "$FABRIC_HOME/bin"
(cd native/actions && go test -race ./... && go build -o "$FABRIC_HOME/bin/fabric-actions" .)
docker build --platform linux/arm64 --build-arg SPAN_UID="$(id -u)" -t fabric-actions:2.339.1 native/actions
fabric actions probe --image fabric-actions:2.339.1 --span --provider alpha --provider beta
```

The probe needs no GitHub credentials. Look for the runner version, different origin and peer boot IDs and a successful Span receipt with processes on both members. Boot IDs distinguish VMs. Check host identities separately to confirm two physical machines.

## Connect GitHub

Create and install a [GitHub App for the runner scale set](https://docs.github.com/en/actions/tutorials/use-actions-runner-controller/authenticate-to-the-api). Grant organization self-hosted runners read and write permission for an organization group. For a repository installation, grant repository administration read and write permission. Keep the PEM key in a private file outside the checkout. Set these variables only for the controller on alpha.

```sh
export FABRIC_ACTIONS_CLIENT_ID='YOUR_APP_CLIENT_ID'
export FABRIC_ACTIONS_INSTALLATION_ID='YOUR_INSTALLATION_ID'
export FABRIC_ACTIONS_KEY_FILE="$HOME/.config/fabric-ci/app.pem"
fabric actions start --repo OWNER/REPO --label fabric-span-arm64 \
  --image fabric-actions:2.339.1 --span --provider alpha --provider beta
```

For a short trial with an existing GitHub CLI login, you can also pipe a GitHub access token to the controller. Use an account authorized to manage runners on that repository. Prefer an installation scoped to the repository for a long-running service.

```sh
gh auth token --hostname github.com | fabric actions start --token-stdin \
  --repo OWNER/REPO --label fabric-span-arm64 --image fabric-actions:2.339.1 \
  --span --provider alpha --provider beta
```

The controller reads one token until EOF. It passes only the per-runner registration configuration to the guest. Use job-scoped OIDC for any separate cloud permissions. Give privileged jobs their own pool and a distinct OIDC subject, for example a dedicated GitHub environment. Keep the subject trusted for deployment out of build and validation jobs.

The controller creates a new scale set and polls for work. Choose a unique label. Repository mode defaults to `.github/workflows/fabric-actions.yml`. To authorize a different manual workflow on main, pass its filename with `--workflow FILE.yml`.

For an organization, replace `--repo OWNER/REPO` with `--org YOUR_ORG --group trusted-ci`. In this mode GitHub enforces the access policy. Restrict the group to selected repositories and trusted workflows pinned to protected refs. The controller rejects the default group but cannot verify your group's policies. The example owner checks assume a personal repository. An organization must select its trusted operators separately.

Once the [experiment workflow](../../.github/workflows/fabric-actions.yml) is on the default branch, select **Actions → Fabric Span experiment → Run workflow** on `main`. The manual job uses `runs-on: fabric-span-arm64` with read-only repository access. The default CI gate still uses GitHub-hosted runners until you enable a separate pool.

The listener and steps start on alpha with `FABRIC_SPAN=local`. Set SPAN_UID to the non-root UID of the user submitting the job so runner files in the shared directory are accessible. The controller sends one just-in-time configuration over stdin. The runner keeps its configuration in private scratch under `/span-local`. Its work folder under `/tmp` is shared, including checkout files and step scripts. The [test script](../../scripts/actions-span.sh) runs parser tests on alpha and peer protocol tests on beta. For the remote process it closes inherited descriptors above 2, clears the inherited environment, sets `FABRIC_SPAN=remote` and closes stdin. Paths under `/span-local` would keep the process on alpha. The script fails if the boot IDs match or either suite fails.

## Run this repository's CI on Fabric

Use one single-guest pool per architecture for the [CI workflow](../../.github/workflows/unkernel.yml). Each pool can run or fall back independently.

A pool is a label and a runner limit, not a set of machines. Leave out `--provider` and each runner goes out as an ordinary fleet job: the scheduler places it on a ready provider of the requested architecture that has the cores and memory free, preferring the one with the least busy host. Raise `--max-runners` to let that many jobs run at once across the fabric. Name one `--provider` only to keep a pool on a single machine.

| Job | Fabric pool | GitHub-hosted fallback |
|---|---|---|
| Kernel build | `fabric-ci-arm64` | `ubuntu-26.04-arm` |
| Checks | `fabric-ci-arm64` | `ubuntu-26.04` |
| ARM64 smoke | `fabric-ci-arm64` | `ubuntu-24.04-arm` |
| x64 smoke | `fabric-ci-x64` | `ubuntu-24.04` |

Each smoke guest downloads the headless browser for its Playwright version and runs the browser tests and demos without sudo. Hosted x64 also installs Chromium's system dependencies. Hosted and Fabric kernel builds use separate cache keys. Publishing, release jobs, forks and non-owner runs stay on GitHub. A hosted fallback needs GitHub Actions capacity and available billing for private repositories.

### Prepare each pool

1. Start every provider that may take a runner with `--work-disk-mib 32768 --max-runtime 8h --allow-guest-network`, and with enough memory and CPUs for the guest. The scheduler does not compare a job with a provider's work disk size or runtime limit, so a provider with smaller limits still receives runners and can fail them. Leave room for the disk floor and cached images. Add `--max-jobs 1` to hold a machine to one job at a time. Keep project workspaces, the host Docker socket and policy credentials out of the guest.
2. On each controller, configure the scale set credentials described above. The separate `gh` login needs read access to workflow runs and pull requests and write access to repository Actions variables. Keep these permissions off the runner.
3. Build and probe the matching image. Both targets mount a private directory from the guest work disk at `/tmp` and drop privileges before reading the runner registration. Only the ARM64 kernel target adds LLVM 22 and Zig for the kernel build.

On the ARM64 controller, probe once without a provider to see where the scheduler puts a guest of this size, then start the pool. More than one runner lets the check and smoke jobs overlap once the kernel is built, and lets runs of different pull requests overlap.

```sh
docker build --platform linux/arm64 --target kernel -t fabric-actions:ci-arm64 native/actions
fabric actions probe --image fabric-actions:ci-arm64 --cpus 14 --memory-mib 32768
gh variable set FABRIC_CI_ARM64_READY --repo OWNER/REPO --body '{}'
fabric actions start --repo OWNER/REPO --workflow unkernel.yml --owner-ci \
  --image fabric-actions:ci-arm64 --label fabric-ci-arm64 --max-runners 3 \
  --readiness-variable FABRIC_CI_ARM64_READY --cpus 14 --memory-mib 32768
```

On the x64 controller, specify `linux/amd64` for both the probe and the listener. The scheduler then considers only native x86-64 providers. This example pins the one such provider, `beta`. The x64 image includes the cross-compiler and static C library that the package build needs for its ARM64 Span helpers.

```sh
docker build --platform linux/amd64 --target ci -t fabric-actions:ci-x64 native/actions
fabric actions probe --provider beta --platform linux/amd64 --image fabric-actions:ci-x64
gh variable set FABRIC_CI_X64_READY --repo OWNER/REPO --body '{}'
fabric actions start --repo OWNER/REPO --workflow unkernel.yml --owner-ci \
  --provider beta --platform linux/amd64 --image fabric-actions:ci-x64 --label fabric-ci-x64 \
  --readiness-variable FABRIC_CI_X64_READY --cpus 12 --memory-mib 24576
```

When the corresponding `_READY` variable shows a future expiry, set the repository Actions variable `FABRIC_CI_ARM64` or `FABRIC_CI_X64` to `true`. Remove that switch to route future jobs to GitHub. Leave the controller running until assigned work finishes.

### When Fabric is unavailable

The controller renews its variable after successful GitHub polls while a provider reports the requested native architecture and direct networking. A pinned pool needs its own provider to report that. A pool without a provider needs any one of them. A busy provider can still accept queued work. Losing every usable provider clears readiness. If the listener or its connection stops, the last heartbeat expires after three minutes.

GitHub chooses runners from the event time. The workflow compares a PR's `updated_at` or a push's `repository.pushed_at` against the expiry. A missing or expired heartbeat sends new events to the hosted label. Manual dispatch has no equivalent event clock and defaults to hosted. Select `use_fabric` only after checking both pools because it accepts a stale heartbeat.

A pool can fail after the last heartbeat or while a run waits for the kernel. GitHub cannot move a queued job between labels. Cancel a stuck run and rerun it to select hosted runners. All reruns use hosted runners. The controller never submits a second copy of a started job to GitHub.

The controller independently checks the original and triggering account IDs against the repository owner, plus the workflow path, run ID, event and source repository. Pushes and manual runs require main. For pull requests, the controller also reads the current PR from GitHub. It requires the owner as author and a matching merge ref, PR number, source repository ID and head commit. Editing a bot's PR leaves its checks on GitHub. Review changes pushed by others to your own PR branch before editing or reopening it. The author check applies to the PR as a whole. Keep the default manual-only controller for any workflow that receives an OIDC identity.

## Check access from GitHub-hosted runners

The optional [Fabric tailnet check](../../.github/workflows/fabric-tailnet.yml) runs on a fresh GitHub-hosted runner. It joins the tailnet with a short-lived identity and checks the provider's TLS public key on TCP 42222. It checks out no repository code and has no Fabric membership. You can run this check independently of the scale set.

1. In Tailscale, set up [workload identity federation](https://tailscale.com/docs/features/workload-identity-federation) for the [GitHub action](https://github.com/tailscale/github-action). Grant only ephemeral auth key creation for your isolated CI tag. Allow only the tag and destination needed by the check. Keep policy administration separate.
2. Require issuer `https://token.actions.githubusercontent.com`, your numeric `repository_id` and owner `actor_id`, `event_name=workflow_dispatch` and `workflow_ref=OWNER/REPO/.github/workflows/fabric-tailnet.yml@refs/heads/main`. A workflow from another branch must be unable to obtain the identity even if it changes the job condition.
3. Set Actions secrets `FABRIC_TS_CLIENT_ID`, `FABRIC_TS_AUDIENCE` and `FABRIC_TS_TAG` from that identity. Set `FABRIC_TS_PROVIDER_IP` to the provider's Tailscale IPv4 address and `FABRIC_TS_PROVIDER_ID` to its full `SHA256:…` ID obtained directly from the trusted provider.
4. Dispatch **Fabric tailnet check** on `main`. A successful check verifies the network path and key. Fabric still requires enrollment before accepting jobs.

## See runner activity

Each runner guest is one Fabric job, recorded in the Fabric home the controller submits from. That is the private home you exported for the controller, so `fabric ps` and `fabric dashboard` in your own home show none of it. Read the controller's home instead, or show both in one page.

```sh
FABRIC_HOME="$HOME/.fabric-ci" fabric ps
fabric dashboard --home "$HOME/.fabric" --home "$HOME/.fabric-ci"
```

The [dashboard](../federated-control.md) labels each machine and job with its fabric. It reads homes on the machine it runs on. A pool whose controller submits on another host, for example over SSH, keeps its history on that host.

A row describes the runner guest. Its program is `start-runner` and its log holds what the runner printed, including the GitHub job's name and result.

```text
Running job: kernel
Job kernel completed with result: Succeeded
```

When GitHub reports a job complete, the controller gives the runner 30 seconds to exit by itself before it cancels the guest. A single-use runner exits after its job, so the row ends as `succeeded` with exit 0. That status is the runner's exit. It was observed for a passing GitHub job. A failed GitHub job has not been observed and probably ends the same way, so read the result from the log or from GitHub. A row that ends as `cancelled` belongs to a runner that was stopped: by controller shutdown, by a pool scaled to zero, or after the 30 seconds.

## Size and stop the pool

- Each guest defaults to 4 CPUs and 8192 MiB. Change these with `--cpus` and `--memory-mib`. `--max-runners` defaults to one job, which consumes one guest on each selected provider in Span mode.
- For a single guest, use a separate label, omit `--span` and select at most one provider. With no selection Fabric chooses a ready fleet provider. Use `--platform linux/amd64` and a matching image for a single x64 guest.
- The sample workflow has six hours. Its providers allow eight hours with `--max-runtime 8h`. The ordinary provider default is one hour. Check every member with `fabric status`. The shortest limit wins.
- `fabric actions start --deadline 30m` allows 30 minutes for capacity and startup by default. The controller adds no guest runtime cap unless you pass `--timeout`, for example `--timeout 7h`. Each member's runtime starts at admission and includes runner startup and cleanup. Increase the workflow and provider limits together for longer workloads.
- Stop the foreground controller with Ctrl-C after jobs finish. Shutdown cancels outstanding Fabric commands, closes the session and attempts to delete the scale set it created. After a crash or cleanup failure, check the logged set ID in GitHub before removing a stale registration.
- Automatic runner updates are disabled. Refresh the pinned runner version and multi-platform image digest, rebuild the image and repeat the probe before GitHub's runner update deadline.
