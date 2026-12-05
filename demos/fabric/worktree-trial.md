# Independent native worktree benchmark

This experiment times a fixed queue with equal numbers of Rspack builds and T3 Code test runs. Each provider forks commands in one long-lived ARM64 Linux environment. Cold jobs get distinct Git checkouts and Cargo targets or node_modules. Warm jobs return to the same checkout. The coordinator uses the fabric's `runIndependent` scheduler over a benchmark-only HTTPS adapter that accepts only the fixture job IDs.

## Prepare the hosts

Use two Linux ARM64 machines with 20 CPUs, cgroup v2 and Docker. Run both from the same immutable image. Install Git, GCC, binutils, coreutils, Perl and Node 26.13.1. Put the Rspack checkout's shallow bare repository at `/fixture/rspack.git`, the project's Rust 1.102 nightly toolchain at `/fixture/toolchain`, and the corresponding offline Cargo registry at `/fixture/cargo/registry`. Set the bare repository's HEAD to commit `07c8868736de8abeb1706f99b1ad2f2ce4d893e7`. Include the registry only. Local Cargo credentials are unnecessary.

Prepare the T3 fixture with [the offline worktree recipe](./t3-worktree/README.md). Mount the resulting `t3` directory read-only at `/opt/t3`. Bind `worktree-job.mjs` read-only at `/worktree-job.mjs`. Start a single container per host with the same settings, capture its full ID, and leave it running through every arm.

```sh
docker run -d --rm --network none --read-only --user 65534:65534 \
  --cap-drop ALL --security-opt=no-new-privileges \
  --cpuset-cpus 0-19 --cpus 20 --memory 64g \
  --tmpfs /work:rw,exec,nosuid,nodev,mode=1777,size=46g \
  --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777,size=8g \
  --mount "type=bind,src=$T3_FIXTURE,dst=/opt/t3,readonly" \
  --mount "type=bind,src=$WORKTREE_JOB,dst=/worktree-job.mjs,readonly" \
  --entrypoint /bin/sleep "$IMAGE_ID" infinity
```

## Run the queue

Give each physical host its own TLS key and certificate valid for its wired provider address. Put a random bearer in a private file shared by the two adapters and the coordinator. Bind each adapter to the cluster link. Run the repository's Node entry from the host so it can issue `docker exec` in its own container. Create a per-host JSON config with these keys and operator-provided values.

```json
{"name":"a","bind":"PROVIDER_ADDRESS","port":47394,"container":"FULL_CONTAINER_ID","tokenFile":"token","cert":"a.crt","key":"a.key"}
```

```sh
node demos/fabric/worktree-trial.mjs serve provider.json
```

Run the coordinator on the first host with both public certificates. Use a new output file. Example coordinator config and command follow.

```json
{"urls":["https://HOST_A:47394","https://HOST_B:47394"],"certs":["a.crt","b.crt"],"tokenFile":"token","output":"mixed.jsonl"}
```

```sh
node demos/fabric/worktree-trial.mjs measure coordinator.json
```

Each JSONL row contains the cold queue, tracked-source edit rebuilds, repeated unit tests, per-job verified outputs, host CPU/pressure deltas, and sampled container memory. The default is four jobs of each kind, in the arm order one/two, two/one, one/two. For the separate saturation pair, set `"jobsPerKind":8` and `"sequence":["two","one"]`. Acquisition of inputs and starting the two environments precede timing. Completed worktrees are removed between arms. Stop the two captured container IDs and the two adapters after the last arm.

## Run the same jobs through the workspace shell

Use the [workspace provider](workspace-shell.md) on each member with the same image, fixture mounts, `/work` tmpfs, and CPU and memory limits. Mount the job script at `/runner/worktree-job.mjs`. Advertise distinct workspace mounts named `rust-1` and `t3-1` through the requested count. The mounted directories must exist before a provider starts. Each job creates its own checkout under `/work` during the cold run. Use `jobCpus: 5` in the shell config and `concurrency: 4` on each provider.

```sh
node demos/fabric/workspace-build-queue.mjs shell.json 4 cold
node demos/fabric/workspace-build-queue.mjs shell.json 4 warm
node demos/fabric/workspace-build-queue.mjs shell.json 4 clean
```

The driver sends ordinary background command lines to one shell and records command placement, elapsed time, and verified outputs. Use `8` in place of `4` for sixteen worktrees.

## Mixed jobs in the workspace shell

The shell contention trial adds TraceDecay's benchmark-harness and SDK packaging tests to the eight Rspack and eight T3 worktrees. Provide the pinned TraceDecay bare repository at `/fixture/trace.git`. Mount the job runner at `/runner/worktree-job.mjs`. Use real workspace providers with sixteen slots each, twenty native cores and `jobCpus: 1` to admit overlapping worktrees and their normal compiler workers. The one-host configuration owns all workspace IDs. For two hosts, register odd indices on A and even indices on B.

```sh
node demos/fabric/workspace-build-queue.mjs shell.json 8 cold --tracedecay
node demos/fabric/workspace-build-queue.mjs shell.json 8 warm --tracedecay
node demos/fabric/workspace-build-queue.mjs shell.json 8 clean --tracedecay
```

To include the [full Sentry frontend build](./sentry-build/README.md), prepare a writable checkout at `/bench/sentry` with the pinned Node 24.23.0 executable at `/fixture/node24` on each prospective owner before timing. Register a `sentry-1` workspace on A for the one-host layout and B for the two-host layout. Add `--sentry` to the cold and clean commands above. It submits Sentry first, enables parallel loaders and checks the emitted asset paths and bytes. The warm phase continues to measure Rspack edit/rebuilds and T3/TraceDecay test reruns. [Physical measurements and proof hashes](../cluster/results/workspace-shell-contention-sparks.json)
