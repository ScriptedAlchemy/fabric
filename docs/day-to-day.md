# A day with Fabric

You work on two projects. [Rspack](https://github.com/web-infra-dev/rspack) is a bundler written in Rust and TypeScript. [T3 Code](https://github.com/pingdotgg/t3code) is a TypeScript monorepo. You have two 20-core ARM64 Linux machines: `alpha` on your desk and `beta` beside it.

Every command and output on this page ran on December 13, 2026. The timed runs used two GX10 machines. The [record](../demos/cluster/results/span-developer-day-2026-12-13.json) lists each run, the load on each host and the attempts that failed.

## The numbers first

Each row is the same work on one machine and on two. Every machine in these runs has 20 cores.

| Work | One machine | Two machines | Runs |
| --- | ---: | ---: | --- |
| `sh check.sh`: build Rspack and run 1,576 T3 Code tests at once | 286 s and 298 s | 243 s and 279 s | 2 each, alternating |
| The Rspack build inside it | 258 s and 273 s | 209 s and 219 s | The same 4 runs |
| The T3 Code tests inside it | 278 s and 289 s | 237 s and 270 s | The same 4 runs |
| The same script with a busy second machine | | 344 s | 1 |
| One shell starts 80 workers that each hash 1 GiB | 92.43 s | 46.71 s | 6 each, [recorded the same day](../demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines) |

- The second machine took the build. The build finished about 50 seconds sooner, and the whole script finished 7 to 55 seconds sooner.
- The tests set the finish time in every run. They are one test runner, and its workers stay in one guest.
- The busy second machine was running its owner's jobs at a load of 20. Sending the build there made the script slower than one machine did.
- Other tenants ran on every host. Two runs for each arrangement do not establish a repeatable speedup.

## Check your machines

```sh
fabric ls
```

```text
PROVIDER  STATE  ID  BACKENDS
alpha  ready  SHA256:95e9…4ad0  wasm,native-vm
beta  ready  SHA256:0fe1…6d3c  wasm,native-vm
  Selects RoCEv2 10.203.0.1 to 10.203.0.2 on rocep1s0f1 with shared RoCEv2 link, …
```

Both machines are ready, and Fabric selected the RoCE link between them. The listing also names every link each machine offers. To add a machine, see [providers](operators/providers.md).

## Share your source once

Your checkouts live in `~/src` on alpha. Share that directory and leave the command running:

```sh
fabric share ~/src --as src --allow-all-members --ttl 24h
```

```text
Exporting /home/you/src as "src" from SHA256:95e9…4ad0, read-write.
Mount grants are issued to every member, including members that join later. Each job gets its own grant, valid for that job only.
```

Every guest that mounts `src` reads and writes these files. An edit you save on alpha is in the guest at its next read.

`--ttl 24h` sets how long one job may use the directory. The default is 10 minutes, and a job that runs longer loses its files.

## Put your tools in an image

A guest has no network, so it cannot download a toolchain or a package. Build a Docker image that holds your compilers and package managers, and install each project's dependencies in `~/src` as usual.

```sh
docker build -t dev:tools --build-arg BASE=developer-mix:local scripts/developer-mix/span
```

[This Dockerfile](../scripts/developer-mix/span/Dockerfile) follows two rules that matter in a span:

- Toolchains live in `/opt`, not in the home directory. A span packs the image's home directory into shared storage each time it opens. With 1.9 GB of toolchains in the home directory, a span took 32 to 36 seconds to open. With an empty home directory it took under a second. [Both are recorded](../demos/cluster/results/span-limits-2026-12-13.json).
- The mount point matches the path where you installed dependencies. Here that is `/work`.

## Build one project

```sh
fabric span --image dev:tools --mount src:/work --cwd /work/rspack --cpus 20 --memory-mib 28672 \
  --env CARGO_TARGET_DIR=/dev/shm/target -- pnpm run build:cli:dev
```

```text
    Finished `dev` profile [unoptimized] target(s) in 1m 19s
packages/rspack-cli build: Done
```

The build ran in the guest on alpha and took 4 minutes 33 seconds from command to exit. Fabric booted both guests from the 12 GB image in about half a second each, because the image was already on both machines. The first use of an image takes about two minutes to export and send.

`CARGO_TARGET_DIR=/dev/shm/target` keeps cargo's output in the guest's own memory. Without it the build also passes, with cargo's output in `~/src/rspack/target` on alpha. That run took 16 minutes 40 seconds, and cargo's part took 13 minutes 36 seconds. [It is recorded](../demos/cluster/results/span-limits-2026-12-13.json).

## Build one project and test the other at once

This is the script you run before you push. It builds Rspack and runs three T3 Code test packages at the same time. Save it as `~/src/check.sh`:

```sh
#!/bin/sh
# check.sh: build Rspack and test T3 Code at the same time.
case ${1-} in
build) cd rspack && CARGO_TARGET_DIR=/dev/shm/target exec pnpm run build:cli:dev ;;
tests) cd t3code && TMPDIR=/dev/shm exec pnpm --filter @t3tools/shared --filter @t3tools/contracts --filter @t3tools/provider-core test ;;
*)
  job() {
    start=$(date +%s)
    sh check.sh "$1" >"$1.log" 2>&1
    code=$?
    echo "$1: exit $code after $(($(date +%s) - start)) s"
    return "$code"
  }
  (export FABRIC_SPAN=remote; job build) &
  build=$!
  job tests &
  tests=$!
  wait "$build"; failed=$?
  wait "$tests" || failed=1
  exit "$failed"
esac
```

Three lines in it are about Fabric:

| Line | Does |
| --- | --- |
| `export FABRIC_SPAN=remote` | Starts the build in the other machine's guest. With one machine, the build stays local. |
| `CARGO_TARGET_DIR=/dev/shm/target` | Keeps cargo's output in guest memory. On the shared directory, cargo took 13 minutes 36 seconds in place of 1 minute 19 seconds. |
| `TMPDIR=/dev/shm` | Keeps the tests' temporary files in guest memory. A span's `/tmp` is shared storage and refuses sockets. |

Run it across both machines:

```sh
fabric span --image dev:tools --mount src:/work --cwd /work --cpus 20 --memory-mib 28672 \
  --record check.jsonl -- sh check.sh
```

```text
build: exit 0 after 209 s
tests: exit 0 after 237 s
```

The tests ran beside the checkout on alpha, and the Rust build ran on beta. The logs are in `~/src/build.log` and `~/src/tests.log`, and the built Rspack is in `~/src/rspack`.

To run the same script on one machine, add `--provider alpha`:

```text
build: exit 0 after 258 s
tests: exit 0 after 278 s
```

With a machine to itself, cargo finished in 1 minute 14 seconds. Beside the tests it took 1 minute 32 seconds. All 1,576 tests passed in every run.

## See what ran where

The receipt on stderr lists each guest. The [helper in the Span guide](span.md#count-the-cores) prints it as a table:

```text
alpha vCPUs 20 processes 1
beta vCPUs 20 processes 3
total vCPUs 40
```

Beta ran three processes: the build and the two `date` calls around it. `check.jsonl` has one line for each. This is the build's line, without its two ID fields:

```text
{"member":"beta","argv0":"sh","start":1797203903309.9773,"end":1797204112387.0112,"userMs":539286.542,"systemMs":76026.194,"maxRssKiB":3401480,"exit":{"status":0}}
```

The build used 539 seconds of user CPU time on beta in 209 seconds of wall time. A program inside the span sees 20 CPUs, the count of its own guest. The span has 40.

## Edit on the host, rerun in the guest

Keep a shell open in the span while you work. Pass `--stdin` with `sh` as the command:

```sh
fabric span --image dev:tools --mount src:/work --cwd /work/t3code --cpus 20 --memory-mib 28672 --stdin -- sh
```

Type a line, save a change to the file in your editor on alpha, then type the line again:

```text
cat packages/contracts/edit-check.txt
saved at 1
cat packages/contracts/edit-check.txt
saved at 2
FABRIC_SPAN=remote cat packages/contracts/edit-check.txt </dev/null
saved at 2
```

The guest read the new contents on its next read, and so did a process on beta. The shell prints no prompt. A command you want on the other machine needs `</dev/null`, because a child that holds the shell's input stays on alpha. Ctrl-D ends the shell and the span.

## What Span spreads by itself

In `check.sh` you chose the machine with `FABRIC_SPAN=remote`. Span chooses by itself when one command starts more processes than the first guest has CPUs. In a [run recorded the same day](../demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines), one shell started 80 workers that each hashed 1 GiB. Span put 40 on each machine, and the command took 46.71 seconds in place of 92.43.

A build tool's own workers do not spread. Cargo's `rustc` processes and a test runner's forked workers stay beside their parent. [Where a process runs](span.md#where-a-process-runs)

## When to use another mode

| You have | Use | Why |
| --- | --- | --- |
| Jobs that must not see each other's files, such as two builds that write `dist/` | [`fabric groups`](operators/groups.md) | Each job gets a private copy of the checkout on fast guest storage |
| A list of independent shell commands | [`fabric batch`](operators/fleet-jobs.md) | Each line gets a fresh guest on a machine with room |
| Browser tests | [`fabric groups`](operators/groups.md) or [`fabric run`](operators/images-and-roots.md) | Chromium needs sockets in `/tmp`, which a span refuses |
| Commands that need the network | [`fabric shell`](operators/workspace-shell.md) | It runs host processes in the machine that owns the worktree |

On December 12, a [Groups run](../demos/cluster/results/developer-mix-2026-12-12.json) built Rspack, ran the T3 Code suite and rendered 89 documents in Chromium in three guests. The Rspack job took 133 seconds with T3 Code on a second machine and 208 seconds with all three on one. That is one pair of runs under changing load.

## Limits found on real projects

These limits appeared in this session. Each one has the workaround used above.

| Limit | What you see | Workaround |
| --- | --- | --- |
| A span's `/tmp` is shared storage | A SQLite test timed out, and a span refuses sockets there | Point `TMPDIR` at `/dev/shm` |
| Shared files are uncached | The full T3 Code suite ran slowly on the second machine, and six tests hit 60-second timeouts. Cargo took ten times as long with its output on the shared directory | Run file-heavy jobs beside the checkout and send CPU-heavy jobs away. Point `CARGO_TARGET_DIR` at `/dev/shm` |
| A job's grant on a shared directory lasts 10 minutes by default | At 600 seconds a build's linker failed with "Permission denied" | Pass `--ttl 24h` to `fabric share` |
| Span counts processes, not CPU use | Two heavy commands both stay in the first guest | Mark one with `FABRIC_SPAN=remote` |
