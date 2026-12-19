# Run CI on the Fabric fleet

GitHub-hosted runners have no usable `/dev/kvm`, no RDMA and only one machine. The `checks` and `smoke` jobs therefore skip about 95 to 150 tests each, and the gate's skip policy does not apply there. The `fleet` job in [the CI workflow](../../.github/workflows/unkernel.yml) runs those tests on the owner's ARM64 machines through `fabric`, and fails on any skip the host could have run.

| Skip on GitHub-hosted runners | Where it runs now |
| --- | --- |
| `needs KVM`, `/dev/kvm exists but this user cannot open it`, `hypervisor is unavailable`, `needs a native VM and /dev/shm` | `npm run gate` on a GX10 |
| `native image has not been built`, `arm64-64k image has not been built` | The gate's `images` step builds both on the GX10 |
| `needs a built checkout`, `needs a built Wasm kernel` in `checks` | The gate builds first, with the kernel pair from `.github/kernel` or a cached source build |
| `needs ARM64 KVM for native Span`, `needs a physical Linux ARM64 host`, `needs an ARM64 guest`, `needs an ARM64 Linux C compiler` | The gate on a GX10 |
| `needs RDMA`, `needs the native peer engine` | The gate on a GX10, which has RoCEv2 devices |
| `needs Chromium` on ARM64 | The gate installs the locked Playwright Chromium first |
| Span with members on two physical machines | `scripts/span-two-host.mjs` from gx10-6a8d to gx10-dd3d over their 200 Gb/s link |
| `needs Apple Virtualization`, `hypervisor is vz` | Not covered. The gate accepts these skips on Linux. |

The gate accepts a capability skip only when the host lacks the capability. On a GX10 a skip for KVM, Linux, `/dev/shm`, an ARM64 compiler, ARM64 KVM Span or a physical ARM64 host fails the job.

## Who reaches the fleet

The job runs for pushes and manual runs on `main`, and for pull requests whose head branch is in this repository. A fork's pull request never reaches it, for two reasons:

- The job's `if:` skips it before GitHub assigns a runner.
- A fork can edit the workflow, so the runner checks again. Before each job, the hook `scripts/fleet-runner-hook.mjs` reads GitHub's event payload and fails the job unless it comes from this repository's `unkernel.yml` with the same conditions. The runner runs its own copy, outside every job workspace.

The repository also requires approval before workflows run for any outside contributor. Anyone with write access can still run code on the fleet hosts as their user through a branch, so give write access only to people you would give a shell on them.

## How a run uses Fabric

The runner `fabric-fleet-acer`, labelled `fabric-fleet`, runs on the Acer as a user service. It checks out nothing and runs no repository code. Each step is a single `fabric on arm host=linux --workspace ...` call, which sends a host process to a provider's [workspace](workspace-shell.md) over a private enrollment:

| Host | Fabric provider | Role |
| --- | --- | --- |
| Acer `gn100-77ed` | `fleet-ci-acer`, the seed | Runs the GitHub runner and submits each step |
| gx10-6a8d | `fleet-ci-6a8d`, workspace `fleet-a` | Gate, and the Span origin |
| gx10-dd3d | `fleet-ci-dd3d`, workspace `fleet-b` | Gate, and the Span peer |

1. The gate step names both workspaces. Fabric picks the GX10 with the lower host CPU use. The command fetches the commit into `checkout/`, then runs that commit's `scripts/fleet-ci.sh gate`. It reinstalls dependencies in a clean tree, restores or builds the Wasm kernels, installs Chromium and runs `npm run gate`.
2. The Span step runs `scripts/fleet-ci.sh span` in `fleet-a`. It builds if the gate ran on the other host, copies the build to gx10-dd3d and runs [`scripts/span-two-host.mjs`](../../scripts/span-two-host.mjs). That script compares the machine IDs and build hashes, enrolls a temporary peer over `10.77.0.0/24` and requires processes on both members.

Each step holds its host's `guard run` lock, so timed measurements wait for it. The Span step takes gx10-6a8d's lock before gx10-dd3d's, the order the measurement helpers use. A second run waits for the first one's checkout lock. Every Fabric home a step creates is inside its run directory, which it removes when it exits.

## Set up the hosts

Each host keeps everything under `~/fabric-hw/fleet-ci`, apart from its user units. Nothing touches the host's own Fabric services.

| Path | Contents |
| --- | --- |
| `fabric/` | A built checkout of this repository that runs the providers and the runner's `fabric` |
| `bin/fabric` | Runs `fabric/packages/cli/dist/cli/main.mjs` with `~/fabric-hw/node/bin/node` |
| `go/` | Go for the native helpers, from go.dev |
| `home/` | The provider's private `FABRIC_HOME` |
| `ws/` on the GX10s | The workspace. It holds `fleet-ci.env`, `checkout/`, the kernel cache and run directories. |
| `runner/`, `runner-hook/` on the Acer | The Actions runner and its job hook |

1. On the Acer, start the seed as `fabric-fleet-ci.service`: `fabric up --fabric-name fleet-ci --name fleet-ci-acer --listen ACER_LAN_IP:42271 --no-announce --max-jobs 1 --max-runtime 4h`. Run `fabric invite --out FILE` once per GX10 and copy each invite to its host.
2. On each GX10, start `fabric-fleet-ci.service` with `fabric join --name fleet-ci-HOST --invite-file FILE --listen LAN_IP:42271 --no-announce --max-jobs 2 --max-runtime 4h --memory-floor-mib 20480 --workspace fleet-a=$HOME/fabric-hw/fleet-ci/ws`. Use `fleet-b` on gx10-dd3d. Once `fabric ls` lists the seed, remove `--invite-file` from the unit and restart it. Then run `fabric approve ACER_ID --workspace-commands` with the seed's ID.
3. Write `ws/fleet-ci.env`. A provider passes only `PATH`, `HOME` and locale variables to workspace processes, so `fleet-ci.sh` reads its settings from this file:

   | Variable | Host | Value |
   | --- | --- | --- |
   | `FABRIC_CI_GUARD` | Both | `$HOME/fabric-hw/span-e/guard` |
   | `FABRIC_CI_PATH` | Both | `$HOME/fabric-hw/fleet-ci/go/bin:$HOME/fabric-hw/node/bin` |
   | `FABRIC_CI_PEER`, `FABRIC_CI_PEER_LISTEN` | gx10-6a8d | `10.77.0.2`, gx10-dd3d's address on the direct link |
   | `FABRIC_CI_LISTEN` | gx10-6a8d | `10.77.0.1` |
   | `FABRIC_CI_PEER_DIR`, `FABRIC_CI_PEER_NODE`, `FABRIC_CI_PEER_GUARD` | gx10-6a8d | The peer's copy of the build, its Node and its guard |

4. On the Acer, register the runner from a [registration token](https://docs.github.com/en/rest/actions/self-hosted-runners#create-a-registration-token-for-a-repository): `./config.sh --unattended --url https://github.com/ScriptedAlchemy/fabric --token TOKEN --name fabric-fleet-acer --labels fabric-fleet`. Copy `scripts/fleet-runner-hook.mjs` to `runner-hook/` and point `ACTIONS_RUNNER_HOOK_JOB_STARTED` in `runner/.env` at a script that runs it with Node. Set `FABRIC_HOME` to the seed's home there. Start `runner/run.sh` as `fabric-fleet-runner.service` with `bin/` first on the unit's `PATH`. `run.sh` takes its `PATH` from its environment and ignores `runner/.path`, so a job could not find `fabric`.

To take the fleet out of CI, stop `fabric-fleet-runner.service`. Pending fleet jobs then wait in GitHub's queue until they time out, and the hosted jobs still report. To change the hook, copy the reviewed file from `main` to `runner-hook/` again.
