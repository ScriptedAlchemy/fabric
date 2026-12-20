# Run Linux CI in Fabric guests

The Fabric CI coordinator starts a native guest when GitHub assigns work to a repository runner scale set. It runs one single-use runner per guest and starts zero guests for an empty queue. The ARM64 scale set has four slots and the x64 scale set has two. Each guest requests four vCPUs, 8 GiB, direct networking, a 15-minute admission deadline, and a 59-minute runtime.

| Same-repository PR work | Fabric label | Hosted fallback |
| --- | --- | --- |
| Fleet, then Linux helpers, then a warm kernel job | `fabric-jit-arm64` | The corresponding hosted ARM64 runner |
| Checks, then a warm kernel job when ARM capacity is exhausted | `fabric-jit-x64` | Hosted x64 for checks and hosted ARM64 for a warm kernel job |
| ARM64 smoke | `fabric-jit-arm64` | Hosted ARM64 |
| x64 smoke | `fabric-jit-x64` | Hosted x64 |

The macOS job allocates one advertised slot per routed job. The kernel job reads a new capacity snapshot before routing smoke tests. Cold ARM64 or Wasm kernel builds use hosted ARM64. A lone x64 cache miss uses hosted x64. If both architectures are cold, the hosted ARM64 job installs pinned binfmt support. Main pushes and dispatches use Fabric only for the fleet job when ARM capacity is available. macOS, image builds for main, and preview signing keep their existing routes. [CI workflow](../../.github/workflows/unkernel.yml)

The coordinator publishes the two free counts and the time of the oldest positive capacity measurement in milliseconds to `FABRIC_RUNNER_CAPACITY` in the `fabric-ci-routing` environment. It refreshes once a minute and withdraws capacity when the coordinator stops or a pool loses health. Missing, invalid, future, and three-minute-old snapshots select hosted runners. Routing happens before GitHub queues the job. If capacity disappears after selection, check its GitHub and Fabric state before cancelling and starting a fresh workflow run. [Routing code](../../scripts/fleet-ci/routing.mjs)

## Prepare the submitter

1. Build the runner image for each native architecture from a trusted checkout. Record each image's ID and architecture on the submitting machine. If needed, transfer the images with `docker save` and `docker load`. [Runner image](../../scripts/fleet-ci/Dockerfile)

   ```sh
   docker build -t fabric-ci:arm64 scripts/fleet-ci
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

4. Build on a trusted machine with Go 1.27.4 or later. Use `GOARCH=amd64` for an x64 submitter.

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

## Check a rollout and recover jobs

Use the unique runner name from GitHub Actions to match a workflow run to its Fabric job ID in the journal. GitHub can report request ID `0` for several jobs and deliver start events after a short job finishes. Check current worker state before restarting the coordinator during a rollout test.

```sh
journalctl --user -u fabric-jit-coordinator.service -u 'fabric-jit@*.service' --since '1 hour ago'
systemctl --user list-units 'fabric-jit@*.service'
```

Use `fabric inspect JOB_ID` to check the guest outcome and GitHub Actions to check the workflow outcome. Before cutover, verify overlapping jobs on the same label, distinct Fabric job IDs, both architectures, coordinator restart with active jobs, and a return to zero active worker units.

To stop new Fabric routing, stop `fabric-jit-coordinator.service`. The worker units continue running. Confirm `FABRIC_RUNNER_CAPACITY` contains two zeros in GitHub or remove the variable if the final publish failed. Start a fresh workflow run to use hosted capacity. Inspect queued and active jobs in GitHub before cancelling or starting a replacement. During a migration, keep the previous service definitions and workflow revision until the new scale sets pass the rollout check.

Keep `~/.local/share/fabric-ci/jit-state` private and preserve its slot markers across restarts. A kernel or CLI exit can leave a remote guest running. When the worker disappears, the coordinator charges its slot until Fabric confirms settlement or 74 minutes have passed since the coordinator observed the inactive worker. Restarting the coordinator restarts that observation window. Once GitHub reports zero assigned jobs for the scale set, the coordinator can start later jobs in other free slots during the hold. After a reconnect, it waits for a fresh zero count before treating the held slot this way.

The coordinator leaves a possibly used registration to GitHub. It removes a leftover registration after a confirmed guest exit or failed setup only when its name, scale set, and known ID still match. Leave active worker units running while changing the coordinator binary or restarting its service.

## Verify the job boundary

Keep the repository approval policy set to require approval for all outside contributors. The guest hook checks the workflow and event before the first job step. It admits same-repository pull requests and main pushes or dispatches. A fork that changes its runner request can consume a guest before the hook refuses the job. [Repository approval policy](https://github.com/ScriptedAlchemy/fabric/settings/actions) · [Event hook](../../scripts/fleet-ci/hook.mjs)

The trusted worker verifies GitHub's JIT envelope and sends three private registration files through Fabric stdin. The guest launcher uses a private ext4 work disk and drops privileges before starting the pinned listener. The job hook deletes the credential files before checkout. Check for `no_new_privs`, a nonroot UID, the private work disk, and the absence of the credential files and Docker socket in a rollout job. The launcher gives each VM a machine ID derived from that boot and a limit of 65,536 open files. Providers in one guest share its identity. Both images can build the static ARM64 Span shims. The idle listener retires after five minutes. [Guest launcher](../../scripts/fleet-ci/start.sh) · [Listener](../../scripts/fleet-ci/listen.sh) · [Job hook](../../scripts/fleet-ci/job-started.sh)

Keep branch write access restricted to trusted contributors. The runner needs outbound access to GitHub and package registries. The guest blocks routes to private IPv4 ranges and disables IPv6 on its interface. Direct networking uses the provider's network and resolver. Keep provider workspaces, Fabric credentials, and the host Docker socket out of CI guests.
