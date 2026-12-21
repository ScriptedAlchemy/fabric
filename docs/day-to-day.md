# A day with Fabric

You work on two projects. [Rspack](https://github.com/web-infra-dev/rspack) is a bundler written in Rust and TypeScript. [T3 Code](https://github.com/pingdotgg/t3code) is a TypeScript monorepo. You have two 20-core ARM64 Linux machines: `alpha` on your desk and `beta` beside it.

The main walkthrough ran on GX10 hosts on December 13 and 14, 2026. It also cites a December 12 Groups run and a December 13 run with a busy Acer GN100 as the second host. The `check.sh` times in the table below were measured at `62d8fbe2`. That script sent the build to the second machine with `FABRIC_SPAN=remote` and kept cargo's output and the tests' temporary files in guest memory. The script on this page declares both jobs with `FABRIC_SPAN_COST` and keeps their files on disk. It ran twice across two GX10s with 16,384 MiB per guest. Those runs are described below. The [day's record](../demos/cluster/results/span-developer-day-2026-12-13.json) lists each run at `62d8fbe2`, the load on each host and the attempts that failed. The [limits record](../demos/cluster/results/span-limits-2026-12-13.json) holds the runs of the script on this page.

## The numbers first

Each row is the same work on one machine and on two. Every machine in these runs has 20 cores.

| Work | One machine | Two machines | Runs |
| --- | ---: | ---: | --- |
| `sh check.sh`: build Rspack and run 1,576 T3 Code tests at once | 286 s and 298 s | 243 s and 279 s | 2 each, alternating |
| The Rspack build inside it | 258 s and 273 s | 209 s and 219 s | The same 4 runs |
| The T3 Code tests inside it | 278 s and 289 s | 237 s and 270 s | The same 4 runs |
| The same script with a busy second machine | | 344 s | 1 |
| One shell starts 80 workers that each hash 1 GiB, with 5 vCPUs in each guest | 92.43 s | 46.71 s | 6 each at `eeec94b5`, [recorded the same day](../demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines) |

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

Both machines are ready, and Fabric selected the RoCE link between them. The listing also names every link each machine offers. To add a machine, see [providers](operators/providers.md). Run every command on this page on alpha, in terminals that export alpha's `FABRIC_HOME`.

## Put your tools in an image

Guests are isolated by default, so they cannot download a toolchain or a package. This walkthrough uses isolated guests. For explicit placements, [`--network direct`](project-commands.md#choose-a-toolchain-and-network) requests outbound access with the provider's `--allow-guest-network` approval. The runs on this page used one image with the compilers, the package managers and both projects' dependencies.

Build the [current Fabric checkout](reference.md#build-from-source) for the CLI and providers. The pinned mix image separately needs the two Wasm kernel files from `a6f3cce`. Follow the [mix image instructions](../native/span/mix-work/README.md) in a separate checkout at that commit.

1. Build `developer-mix:local` with the first recipe in [the developer-mix guide](../scripts/developer-mix/README.md). It starts from the [mix base image](../native/span/mix-work/README.md) and pins Rspack at `adef82d5` and T3 Code at `1aeee2d7`.
2. Build the span image from it:

	```sh
	docker build -t dev:tools --build-arg BASE=developer-mix:local scripts/developer-mix/span
	```

3. On alpha, use Bash to copy the projects to a fresh directory. If `~/fabric-day` already exists, choose a new name throughout. The recorded sessions extracted a prepared archive of these projects. This example gets them from the image.

	```bash
	(
	set -eo pipefail
	mkdir -m 700 ~/fabric-day
	mkdir ~/fabric-day/src
	docker run --rm dev:tools sh -ec 'mkdir /out; cp -a /work/rspack /out/rspack; git clone -q /opt/t3.git /out/t3code
		cd /out/t3code; git checkout -q 1aeee2d73bea54fbc15c2e31d7f5b6cb47174e5d; tar -xf /opt/t3-deps.tar; tar -C /out -cf - rspack t3code' | tar -xf - -C ~/fabric-day/src
	)
	```

[This Dockerfile](../scripts/developer-mix/span/Dockerfile) follows two rules that matter in a span:

- Toolchains live in `/opt`, not in the home directory. A span packs the image's home directory into shared storage each time it opens. With 1.9 GB of toolchains in the home directory, a span took 32 to 36 seconds to open. With an empty home directory it took under a second. [Both are recorded](../demos/cluster/results/span-limits-2026-12-13.json).
- The mount point matches the path where the dependencies were installed. Here that is `/work`, so the guests mount `~/fabric-day/src` there.

## Share your source once

After the copy succeeds, share only the new source directory on alpha and leave the command running.

```sh
fabric share ~/fabric-day/src --as src --allow-all-members
```

```text
Exporting /home/you/fabric-day/src as "src" from SHA256:95e9…4ad0, read-write.
Mount grants are issued to every member, including members that join later. Each job gets its own grant, valid for that job only.
```

Every guest that mounts `src` reads and writes these files. An edit you save on alpha is in the guest at its next read. A job keeps the directory until it ends.

Give each job of the walkthrough its own output directory on disk that both machines can mount. Each `fabric share` stays in the foreground until you stop it, so run each in its own terminal on alpha, and wait for its `Mount grants are issued` line before you start a span:

```sh
mkdir -p ~/fabric-day/out/build ~/fabric-day/out/tests
fabric share ~/fabric-day/out/build --as build-out --allow-all-members
```

```sh
fabric share ~/fabric-day/out/tests --as test-tmp --allow-all-members
```

## Build one project

```sh
fabric span --provider alpha --image dev:tools --mount src:/work --cwd /work/rspack --cpus 20 --memory-mib 28672 --deadline 15m \
  --env CARGO_TARGET_DIR=/work/rspack/target-default -- pnpm run build:cli:dev
```

```text
    Finished `dev` profile [unoptimized] target(s) in 18m 59s
packages/rspack-cli build: Done
```

The build ran in the guest on alpha and took 23 minutes 40 seconds from command to exit, in one run at `f7dd107f`. Fabric booted the guest from the 12 GB image in about half a second, because the image was already on the machine. The first use of an image takes about two minutes to export and send.

`CARGO_TARGET_DIR` names a new directory beside the checkout, on alpha's disk. Ordinary reads on the shared directory go directly to alpha. Mapped pages can still be cached. The [request counts](../demos/cluster/BENCHMARKS.md#what-a-shared-directory-costs-each-file) show where it goes. At `62d8fbe2` the same build with cargo's output in guest memory took 4 minutes 33 seconds. [Both runs are recorded](../demos/cluster/results/span-limits-2026-12-13.json).

## Build one project and test the other at once

This is the script you run before you push. It builds Rspack and runs three T3 Code test packages at the same time. Save it as `~/fabric-day/src/check.sh`:

```sh
#!/bin/sh
# check.sh: build Rspack and test T3 Code at the same time.
# Each job keeps its output in its own shared directory on disk, mounted at /scratch/build and /scratch/tests. The tests use
# SQLite, which needs every connection in one guest, so everything the tests job starts stays in the guest that job runs in.
case ${1-} in
build) cd rspack && CARGO_TARGET_DIR=/scratch/build/target exec pnpm run build:cli:dev ;;
tests) cd t3code && TMPDIR=/scratch/tests FABRIC_SPAN=local exec pnpm --filter @t3tools/shared --filter @t3tools/contracts --filter @t3tools/provider-core test ;;
*)
  job() {
    start=$(date +%s)
    FABRIC_SPAN_COST=cpu:10m sh check.sh "$1" >"$1.log" 2>&1
    code=$?
    echo "$1: exit $code after $(($(date +%s) - start)) s"
    return "$code"
  }
  job tests &
  tests=$!
  job build &
  build=$!
  wait "$build"; failed=$?
  wait "$tests" || failed=1
  exit "$failed"
esac
```

Four settings in it are about Fabric:

| Line | Does |
| --- | --- |
| `FABRIC_SPAN_COST=cpu:10m` | Declares the job heavy: it will use about ten minutes of CPU. Span balances declared jobs across the machines by how many each is running for its vCPUs. With one machine, both stay local. |
| `CARGO_TARGET_DIR=/scratch/build/target` | Keeps cargo's output in the build's own directory on disk. |
| `TMPDIR=/scratch/tests` | Keeps the tests' temporary files in the tests' own directory on disk. |
| `FABRIC_SPAN=local` | Keeps every process the tests start in the tests' guest. The tests use SQLite, and a database in WAL mode needs all its connections in one guest. |

Run it across both machines:

```sh
fabric span --provider alpha --provider beta --image dev:tools --mount src:/work --mount build-out:/scratch/build --mount test-tmp:/scratch/tests \
  --cwd /work --cpus 20 --memory-mib 16384 --deadline 15m --record check.jsonl -- sh check.sh
```

This command reserves 16,384 MiB per guest. The 15-minute deadline allows time to stage the image and start both guests. Here is one run at `69e09202`.

```text
tests: exit 0 after 417 s
build: exit 0 after 888 s
```

Cargo finished in 10 minutes 57 seconds and all 1,576 tests passed. Span kept one job on alpha and sent the other to beta. The log durations place the tests on alpha and the build on beta. The process records name `sh` without its arguments. The script does not choose which: each job runs `date` before its command, so either can reach Span first. An earlier run at `14c4c20d` placed them the other way round and took 1,312 s against this run's 916 s, under a different load. The logs are in `~/fabric-day/src/build.log` and `~/fabric-day/src/tests.log`, and the built Rspack is in `~/fabric-day/src/rspack`.

To run the same script on one machine, omit `--provider beta`. On one machine the declarations move nothing. This is one run of this script at `f7dd107f` with `--memory-mib 16384`:

```text
tests: exit 0 after 667 s
build: exit 0 after 1747 s
```

Cargo finished in 24 minutes 19 seconds and all 1,576 tests passed. At `62d8fbe2`, an earlier script ran the build and tests in 258 s and 278 s with cargo output and test temporary files in guest memory. [The limits record](../demos/cluster/results/span-limits-2026-12-13.json) holds both runs with files on disk.

The one-machine run and the two-machine run differ in commit and in the load on their hosts. They show that the script works either way, and they do not compare one machine with two.

## See what ran where

The receipt lists each guest. Pass `--report-fd 3` to write it to descriptor 3, or read it later with `fabric inspect JOB --json`. The [helper in the Span guide](span.md#count-the-cores) prints it as a table:

```text
alpha vCPUs 20 processes 1
beta vCPUs 20 processes 1
total vCPUs 40
```

Beta ran one process for alpha: the build job. Everything that job started ran in beta's guest too. `check.jsonl` has a line for it and a line for the script itself on alpha. The line attributed to the build is shown here with the two ID fields omitted.

```text
{"member":"beta","argv0":"sh","start":1797263729332.5952,"end":1797264618130.4937,"userMs":488055.896,"systemMs":135549.95,"maxRssKiB":3400832,"exit":{"status":0}}
```

The build used 488 seconds of user CPU time and 136 seconds of system time on beta in 888 seconds of wall time. A program inside the span sees 20 CPUs, the count of its own guest. The span has 40.

## Edit on the host, rerun in the guest

Keep a shell open in the span while you work. Pass `--stdin` with `sh` as the command:

```sh
fabric span --provider alpha --provider beta --image dev:tools --mount src:/work --cwd /work/t3code --cpus 20 --memory-mib 16384 --deadline 15m --stdin -- sh
```

In the new T3 Code checkout on alpha, create `packages/contracts/edit-check.txt` with the text `saved at 1`. Read it in the guest, change the text on alpha and read it again.

```text
cat packages/contracts/edit-check.txt
saved at 1
cat packages/contracts/edit-check.txt
saved at 2
FABRIC_SPAN=remote cat packages/contracts/edit-check.txt </dev/null
saved at 2
```

Both guests read the new contents. When you finish, press Ctrl-C in each of the three share terminals. The shell prints no prompt. A command you want on the other machine needs `</dev/null`, because a child that holds the shell's input stays on alpha. Ctrl-D ends the shell and the span.

## What Span spreads by itself

In `check.sh` you named no machine. You declared each job heavy with `FABRIC_SPAN_COST=cpu:10m`, and Span put one on each guest. For other work Span chooses by itself when one command starts more processes than the first guest has CPUs. In a [run recorded on December 13](../demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines) at `eeec94b5`, one shell started 80 workers that each hashed 1 GiB. Each guest had 5 vCPUs and each worker carried a `FABRIC_SPAN_COST=cpu:5s` hint. Span put 40 on each machine, and the command took 46.71 seconds in place of 92.43. Span has since begun to read each guest's load, and that run has not been repeated.

A build tool's own workers do not spread. Cargo's `rustc` processes and a test runner's forked workers stay beside their parent. [Where a process runs](span.md#where-a-process-runs)

## When to use another mode

| You have | Use | Why |
| --- | --- | --- |
| Jobs that must not see each other's files, such as two builds that write `dist/` | [`fabric groups`](operators/groups.md) | Each job gets a private copy of the checkout on fast guest storage |
| A list of independent shell commands | [`fabric batch`](operators/fleet-jobs.md) | Each line gets a fresh guest on a machine with room |
| Browser tests that need a private `/tmp` | [`fabric groups`](operators/groups.md) or [`fabric run`](operators/images-and-roots.md) | Each group and each single guest keeps `/tmp` on its own disk. In a native Span, set `TMPDIR` for the browser alone to a directory under `/span-local`. |
| Commands that need the host's own network, VPN or tools | [`fabric shell`](operators/workspace-shell.md) | It runs host processes in the machine that owns the worktree |

For a guest with outbound access, use `--network direct` on `fabric run` or `fabric span`. Each provider needs `--allow-guest-network`.

On December 12, a [Groups run](../demos/cluster/results/developer-mix-2026-12-12.json) built Rspack, ran the T3 Code suite and rendered 89 documents in Chromium in three guests. The Rspack job took 133 seconds with T3 Code on a second machine and 208 seconds with all three on one. That is one pair of runs under changing load.

## Limits found on real projects

These limits appeared in these sessions. Each one has what to do about it.

| Limit | What you see | Workaround |
| --- | --- | --- |
| A span's `/tmp` is shared storage | A SQLite database there committed about 200 times a second | Give each job its own shared directory on disk and point `TMPDIR` at it |
| Shared directories refuse sockets and FIFOs | In a run at `cd324051`, Chromium could not bind its profile socket on a shared directory and failed with errno 95 | In native Span, set `TMPDIR` for that program alone to a new directory under [`/span-local`](span.md#files) on its guest’s work disk |
| A SQLite database in WAL mode needs all its connections on one member | A connection on another member receives `SQLITE_IOERR_SHMMAP` while the first holds the index mapping. [Earlier runs lost rows](../demos/cluster/BENCHMARKS.md#span-limits-found-on-real-projects) | Keep every process that opens the database on one member with `FABRIC_SPAN=local`, or use `journal_mode=DELETE` |
| Ordinary reads and writes on shared files go directly to the owner | The full T3 Code suite ran slowly on the second machine, and six tests hit 60-second timeouts. A build with cargo's output on a shared directory took 17 to 29 minutes | Run file-heavy jobs beside the checkout and send CPU-heavy jobs away. [Request counts](../demos/cluster/BENCHMARKS.md#what-a-shared-directory-costs-each-file) show where the cost goes |
| Span reads load, and a job that has not started working shows none | Two heavy commands that start in the same millisecond both stay in the first guest | Give each the same `FABRIC_SPAN_COST=cpu:10m` |
