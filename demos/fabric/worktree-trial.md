# Workspace worktree benchmark

This workload sends a fixed queue of Rspack builds and T3 Code test runs through the enrolled workspace shell. Each provider forks commands in its own ARM64 Linux environment. Cold jobs get distinct Git checkouts and Cargo targets or node_modules. Warm jobs return to the same checkout. Workspace ownership determines which provider runs each job.

## Prepare the hosts

Use two Linux ARM64 machines with equivalent CPU and memory limits. Install Git, GCC, binutils, coreutils, Perl and Node 26.13.1 in each provider's environment. Put the Rspack checkout's shallow bare repository at `/fixture/rspack.git`, the project's Rust 1.102 nightly toolchain at `/fixture/toolchain`, and the corresponding offline Cargo registry at `/fixture/cargo/registry`. Set the bare repository's HEAD to commit `07c8868736de8abeb1706f99b1ad2f2ce4d893e7`. Include the registry only. Local Cargo credentials are unnecessary.

Prepare the T3 fixture with [the offline worktree recipe](./t3-worktree/README.md). Put the resulting `t3` directory at `/opt/t3` and [the job runner](worktree-job.mjs) at `/runner/worktree-job.mjs` on each owner. The provider's OS user needs a writable `/work` directory with enough space for all of its worktrees. Keep fixture inputs read-only and collect their versions before timing. If providers run in containers, keep the same image and resource limits for every arm and allow network access to the enrollment seed and caller.

## Run the queue through the workspace shell

Enroll the [workspace providers](workspace-shell.md) with the same image, fixture mounts, `/work` tmpfs, and CPU and memory limits. Mount the job script at `/runner/worktree-job.mjs`. Advertise distinct workspace mounts named `rust-1` and `t3-1` through the requested count. The mounted directories must exist before a provider starts. Each job creates its own checkout under `/work` during the cold run. Approve the shell caller on each destination. The enrolled CLI provider has one process slot, so jobs on the same owner run in order.

```sh
node demos/fabric/workspace-build-queue.mjs 4 cold --cpus 5
node demos/fabric/workspace-build-queue.mjs 4 warm --cpus 5
node demos/fabric/workspace-build-queue.mjs 4 clean --cpus 5
```

The driver sends ordinary background command lines to one shell and records command placement, elapsed time, and verified outputs. Use `8` in place of `4` for sixteen worktrees.

The earlier [native worktree measurements](../cluster/results/native-rspack-t3-worktrees.json) used a different scheduler and a benchmark-only adapter, now removed. Its [pinned source](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/4ccae684386f3666dcdfd517134bae037c504693/demos/fabric/worktree-trial.mjs) records the method behind those results. Current workspace runs have their own receipts and admission behavior; the historical timings are not measurements of the current shell.

## Mixed jobs in the workspace shell

The shell contention trial adds TraceDecay's benchmark-harness and SDK packaging tests to the eight Rspack and eight T3 worktrees. Provide the pinned TraceDecay bare repository at `/fixture/trace.git`. Mount the job runner at `/runner/worktree-job.mjs`. The recorded contention trial used sixteen slots per provider and twenty cores. With the enrolled CLI, overlapping jobs run on different providers. The one-host configuration owns all workspace IDs. For two hosts, register odd indices on A and even indices on B.

```sh
node demos/fabric/workspace-build-queue.mjs 8 cold --tracedecay
node demos/fabric/workspace-build-queue.mjs 8 warm --tracedecay
node demos/fabric/workspace-build-queue.mjs 8 clean --tracedecay
```

To include the [full Sentry frontend build](./sentry-build/README.md), prepare a writable checkout at `/bench/sentry` with the pinned Node 24.23.0 executable at `/fixture/node24` on each prospective owner before timing. Register a `sentry-1` workspace on A for the one-host layout and B for the two-host layout. Add `--sentry` to the cold and clean commands above. It submits Sentry first, enables parallel loaders and checks the emitted asset paths and bytes. The warm phase continues to measure Rspack edit/rebuilds and T3/TraceDecay test reruns. [Physical measurements and proof hashes](../cluster/results/workspace-shell-contention-sparks.json)
