# Choose a machine by what the job needs

Most jobs never name a machine. Describe what the job needs, such as an ARM64 guest or a Linux host, and Fabric picks a ready provider that has it. Use this page when a command must run on a particular kind of machine, or when Fabric reports that nothing matches.

You need at least one [enrolled provider](setup.md). Run `fabric status` to see each provider's architecture, backends and free capacity.

## Ask for an ARM64 Linux guest

```sh
fabric on arm host=linux -- uname -sm
fabric explain last
```

The first command prints `Linux aarch64` from a native VM on a Linux ARM64 provider. `explain` names the provider and repeats the requirement in its reason. A guest launched by `fabric on` sees no project files by default. Add `--project .` to give the guest a [private copy](project-commands.md#copied-and-live-project-files) of this directory at `/workspace`, or `--project . --live` to share the directory itself read-write with eligible providers.

To preview the request, add `--dry-run`. A dry run contacts no provider, so it shows the request and leaves matching to launch.

```sh
fabric on arm host=linux --dry-run -- uname -sm
```

```text
uname · fleet guest · stock Linux
The scheduler selects a ready provider with capacity. Requires arm64, host=linux.
1 CPUs · up to 2048 MiB per guest · isolated network
No project files mounted.
Plan only. Admission, image and file access are checked at launch.
```

## Requirement terms

A provider must match every term. Separate terms with spaces or commas, and put them before any option, as in `fabric on arm --cpus 4 -- nproc`.

| Term | Matches |
| --- | --- |
| `arm`, also `arm64` or `aarch64` | A provider whose native VM runs ARM64 guests. The job runs in that native VM. |
| `x64`, also `amd64` or `x86_64` | A provider whose native VM runs x86-64 guests. The job runs in that native VM. |
| `native` | A provider with a usable native VM |
| `wasm` | A provider that runs the Wasm guest. The job runs in Wasm. |
| `host=linux` | A provider whose host runs Linux, with KVM for native guests |
| `host=macos` | A provider whose host runs macOS. The Linux guest can run in Apple Virtualization or Wasm. |
| `linux` | Any Linux guest. With `--workspace`, a Linux host |
| `macos` | The macOS host itself, through an [approved host workspace](#run-macos-tools-or-cuda-on-a-host) |
| `cuda` | An NVIDIA GPU on a Linux host, through an [approved host workspace](#run-macos-tools-or-cuda-on-a-host) |

With `--workspace`, `arm` and `x64` match the host processor. For guest jobs they select a native VM, so `arm wasm` is refused as a conflict. A provider that cannot allocate a native work disk does not match `arm`, `x64` or `native`. `fabric on auto -- COMMAND` skips the terms and takes any provider with room.

`host=macos` and `macos` ask for different things. `fabric on host=macos -- uname -s` prints `Linux` from a guest that happens to run on a Mac. `fabric on macos` asks for macOS itself, which no guest can provide, so Fabric refuses it without a host workspace:

```text
fabric: macos needs an approved host workspace. Use fabric on macos --workspace NAME -- COMMAND. Linux guests cannot provide macos.
```

## Keep the requirement with the project

`fabric run --requires` takes the same terms and gives one guest a [private copy](project-commands.md#copied-and-live-project-files) of the project. Keep the requirement in `fabric.ts`, then pass `--placement project` to apply it.

```ts
export const project = {
  image: "node:24-bookworm",
  placement: { requires: ["arm", "host=linux"] },
};
```

```sh
fabric run --requires arm npm test
fabric run --placement project --dry-run npm test
fabric dev app --placement project
```

The plan's reason includes `Requires arm64, host=linux.` when `--placement project` applies the project placement. `--requires` and `placement.requires` describe guests only, so `macos` and `cuda` are refused there. Host workspaces always take an explicit `fabric on ... --workspace NAME`. Set `placement: "auto"` instead to let Fabric choose between one provider, a Span and this machine at each run. [Project settings](project-commands.md#choose-providers-for-a-repository) covers the other fields of `fabric.ts`.

A named environment accepts `--requires` with `--fleet` or `--span`. Every environment runs on the Span runtime, even with one member, and the native Span agent runs on ARM64 today. `fabric dev app --fleet --requires arm` works. Inside an environment created with `--allow-dispatch`, an interactive shell can run `fabric on arm host=linux -- COMMAND` as a [private check](environments.md#a-day-in-one-repository) with the same terms. With a [CUDA grant](environments.md#send-cuda-work-from-the-shell), `fabric on cuda -- COMMAND` reaches one host workspace. `--requires x64` is refused with `Persistent native guests need ARM64. Use fabric on x64 for a one-shot job.` On an x86-64 provider, an environment without an image runs in the Wasm guest.

## When nothing matches

When no ready provider matches the requirements, Fabric stops before sharing project files. A compatible provider can still be busy. A fleet job can queue for capacity until its deadline.

```text
fabric: No ready guest provider matches arm64, host=linux. Check fabric status.
```

1. Run `fabric status`. Each provider lists its architecture and backends, and an unavailable provider lists the reason, such as `quiet until 2026-12-17T15:30:00.000Z` or a native admission refusal.
2. Run `fabric doctor` on the provider you expected to match. It reports whether the native VM can boot there.
3. Drop a term the job does not need, or [enroll a machine](setup.md) that has it.

When choosing [across enrollments](operators/fleet-jobs.md#use-providers-from-another-enrollment), Fabric weighs network cost against CPU contention and expected guest execution time.

Within one enrollment, Fabric first checks the requested resources and provider limits for an unpinned guest. When CPU samples are available, it prefers machines with enough estimated idle capacity for the guest, even if a busier provider already has the image. It multiplies unreserved cores by the host idle fraction. Within that group, a cached image takes priority and lower host CPU use breaks ties. Without a sample for the leading provider, Fabric keeps the capacity and cache ranking.

Guests rarely use every vCPU they reserve. A provider first offers its unreserved cores. When its CPU has stayed partly idle for ten seconds, it also offers those idle cores, until guests have reserved twice the machine's cores. A new guest counts in full for 15 seconds, until its load shows in the readings. [Memory](operators/providers.md#memory-of-running-guests) has its own rule. At 95% CPU for five seconds the provider stops taking new guests.

CPU pressure includes other applications. The provider samples roughly once per second. A busy machine can still take a job when all eligible machines are busy. Explicit provider choices stay pinned and running guests stay in place.

Fleet project jobs from one Fabric home take turns. When several projects wait for the same provider, the eligible project that provider served least recently goes first. A refused attempt rejoins the queue after its cooldown. Jobs from another submitting home compete for capacity without this order.

Starting an environment waits while every suitable provider is full or paused, for up to 60 seconds, or 15 minutes with an image. It prints once why it is waiting and on which providers. If none frees up, the error names each provider and its reason. An environment that no ready provider can ever run is refused at once.

A provider in `fabric quiet` finishes its running jobs and declines new ones. Automatic placement skips it. A live plan still reports permanent incompatibilities it can determine from the quiet provider’s advertised limits and backends. An update can keep the provider paused after `fabric quiet off`.

## Run macOS tools or CUDA on a host

A host workspace is a worktree that a provider owns on its own disk. A command there runs as the provider's OS user, with the host's tools, files and network. No guest starts. The provider's operator declares the worktree with `--workspace NAME=DIR` and approves each caller. Follow [the workspace shell guide](operators/workspace-shell.md#declare-the-worktrees) for both steps, and approve only callers you would give a shell on that machine.

```sh
fabric on macos arm --workspace app -- xcodebuild -version
```

Repeat `--workspace` to offer several worktrees. Fabric runs the command once, on the least busy matching workspace with a free slot. It copies nothing between machines, so each workspace you name must already hold the code you want to run. Changes stay in that worktree on that machine. A workspace needs as many free cores as `--cpus` asks for, one by default.

For a Linux program that needs one operation on a Mac, [grant a host function](host-calls.md) through the SDK. The owner can send the request to a Mac outside the guest pool without sharing a host workspace.

### CUDA

`cuda` needs a Linux host with the NVIDIA driver. The probe needs Python 3 on the host for direct commands or inside the image for container commands. Before your command, Fabric runs a short Python probe that loads `libcuda.so.1` through `ctypes`, calls `cuInit` and requires at least one device from `cuDeviceGetCount`. A workspace whose probe fails is skipped. If every probe fails, the job fails with each workspace's reason.

```sh
fabric on cuda --workspace train -- python3 train.py
```

The command runs directly on the host and sees the GPUs available to the provider's OS user.

To run in a container instead, add `--image NAME` with an image that already exists in Docker on that provider.

```sh
fabric on cuda --workspace train --image train:local --dry-run -- python3 train.py
fabric on arm cuda --workspace train --image train:local -- python3 train.py
```

```text
python3 · workspace train
Requires cuda in an approved host workspace. Docker image train:local sees device 0 and the workspace read-write, with networking disabled.
Plan only. No probe or command started.
```

Docker runs the probe in a read-only container without mounting the workspace, then runs your command in a separate container from the same image. The container gets the CDI device `nvidia.com/gpu=0`, runs as the provider user's UID and GID, and sees the worktree read-write at `/workspace`. It has no network, drops every capability and never pulls. Set up the provider with [Docker CDI devices](https://docs.docker.com/reference/cli/docker/container/run/#cdi-devices) and the [NVIDIA Container Toolkit sample workload](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/sample-workload.html), and build or load the image there before the first run.

Fabric does not reserve or pool GPUs. Two jobs on one machine both see device 0, and a job sees only the GPUs of the machine it runs on.

An environment shell can send work here too. Create the environment with `--allow-dispatch --allow-cuda train --cuda-image sha256:DIGEST`, then run `fabric on cuda -- python3 train.py` in its shell. The owner's CLI runs the command in the granted workspace and image. [Send CUDA work from the shell](environments.md#send-cuda-work-from-the-shell) covers the grant.

### Why a guest cannot use the GPU

Fabric guests have no physical device passthrough. A native guest gets virtio disks, a console and 9p file shares. A Linux GPU driver controls the device through `ioctl` calls and memory mappings of device registers. 9p carries file operations, so a `/dev/nvidia0` path exported into a guest gives it a name and no device. CUDA work therefore runs on the host, in a host workspace.
