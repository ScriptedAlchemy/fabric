# fabric-span

`fabric-span` is the agent that runs inside each member guest of a Fabric span. It is one static linux/arm64 Go binary that uses only the standard library. It runs in the native VM guest, Linux 6.12 under KVM, and in the Wasm guest, Linux 7.3 with aarch64 user space.

It decides at each exec whether a process starts in this guest or on another member. A process owns no memory pages when it execs, so it can move then without sharing a page between hosts.

## Roles

`fabric-span member --name NAME [--cpus N]` speaks the hub protocol on stdin and stdout. It sends `hello` and starts each process the hub sends. A `spawn` with `supervise: true` is the user's root command, and it runs under the exec supervisor.

The supervisor installs a seccomp filter that sends `execve` and `execveat` to the member as user notifications. For each exec it applies the placement rule below. A local exec continues unchanged. A remote exec gets the stub path `/.s` written over its path in the caller's memory and then continues, so the kernel runs the stub.

`/.s` is a FUSE filesystem whose root is one regular file holding the stub executable. The kernel opens that file after it has copied the path and before it lets a vfork parent run again. The supervisor writes the caller's original bytes back while it answers that open. It takes a pidfd of the exec'ing thread at the notification and writes only while that thread is alive and blocked in the open. A redirect whose thread exits, or execs again, is dropped without a write, and its slot is freed. So is a redirect whose process exits before its stub checks in.

An exec that fails before the kernel opens `/.s` returns to its caller with `/.s` in its memory, and seccomp says nothing when it returns. The supervisor therefore keeps local every exec it can see will fail that way: an `execveat` with any flag, and a caller whose `PF_NPROC_EXCEEDED` flag is set. Two causes remain that it cannot foresee: a kernel allocation failure in `alloc_bprm`, and a fatal signal between the continue and the open. Either leaves `/.s` in the caller's path buffer, and in a vfork parent's memory. Only a mechanism that sees the syscall return, such as ptrace, or one that never writes the caller's memory, would close them. A caller that shares its memory with its parent, such as `posix_spawn`, `vfork` or Go's `os/exec`, finds its path intact when the call returns. A thread that reads the path while the exec is in flight can still see `/.s` for that short time.

The stub is a small static C program embedded in `fabric-span` and served as `/.s`. It asks the supervisor over the abstract socket `@fabric-span.stub` what it stands in for. The supervisor finds the stub by its pid, gives it an id and sends a `spawn` to the hub. The `spawn` carries the caller's effective uid and gid, its supplementary groups, umask and all 16 resource limits. The other member starts the process through the static `span-start` trampoline embedded in the agent. It reads the same JSON spawn frame on fd 3, sets the limits, umask, groups, gid and uid, in that order, and then execs the program. The stub receives binary output frames from the supervisor, writes them to the caller's original fds 1 and 2 through one blocking writer per stream, sends per-stream credits after bytes are written, forwards catchable signals, and ends as the real process ended, with the same exit status or killed by the same signal. Descriptor passing with `SCM_RIGHTS` was considered. It cannot carry the caller's output descriptors across a member or host boundary; the remote process still needs the frame relay. Passing fds only between the stub and its local supervisor would move descriptor ownership and blocking writes into the Go supervisor while leaving the same cross-host relay and per-stream backpressure problem. The shim therefore keeps ownership of the caller's original descriptors, uses one writer thread for each stream, and returns credits only after a successful write. It does not consume fd 0. Its command line is the original one, because the bytes are back before the kernel copies `argv`. If the other member could not start the process, the stub execs it here.

`fabric-span member --shared DIR [--user USER]` seals the member's file tree before it says hello, as root. It refuses to start when an export is mounted at or under `/tmp`, `/var/tmp` or the home directory, since its own directories would hide it. It ensures the target directories exist, then one member claims a session-wide initialization in `DIR/.init-session`. The initializer copies each root target into a private staging directory under that state directory, preserves existing files, modes exactly and hard links as links, renames each complete tree to `DIR/tmp`, `DIR/var-tmp` or `DIR/home`, and only then publishes the session ready marker. Other members wait for that marker and bind the published directories. A failed copy removes partial published trees and writes a terminal error; every waiting member reports it. Startup cancellation ends a wait, and a member that exits before completing initialization fails the span. It then creates the stub's mount point `/.s` and remounts the root, `/run` and `/dev` read-only where each is a mount of its own. `--user` names the root command's user, NAME, UID, NAME:GID or UID:GID, resolved in the root's `/etc/passwd`; the member starts the root command as that user with `HOME` its home directory, and processes placed on other members carry their caller's credentials as before. `fabric span` passes the image's user there and starts the member itself as root: every member mounts the span's shared export at `/run/fabric-span/shared`, and the bootstrap writes the agent to `/run/fabric-span/agent` while the root can still take it. A member that cannot seal its root exits with status 2 and the reason on stderr.

## File tree

A span promises one file tree, so a member writes only where every member sees the write. Every member mounts the same exports. The places programs write by convention, `/tmp`, `/var/tmp` and the home directory, are directories of one export that the client's provider publishes to the members for the run only and removes afterwards. Each starts with what the root holds there. Everything else a program could write would be private to its member, so it is read-only, and a write there fails with `EROFS` on every member, the origin included:

| path | in a span member |
|---|---|
| exports the user mounts, `/tmp`, `/var/tmp`, the home directory | shared by every member; owners are the export's, as on any Fabric export |
| `/`, `/run`, `/dev` | read-only; device nodes in `/dev` stay usable |
| `/dev/shm` | private to each member |
| `/sys/fs/cgroup` | writable by root and private to each member; a cgroup made on one member does not exist on another |
| `/proc`, `/sys`, `/dev/pts` | the kernel's own; a regular file cannot be created there |

A command that writes elsewhere, such as a build that cleans its source tree first, fails instead of changing one member's files only. To make another path writable, mount a read-write export there. `/dev/shm` is the one private place, because it cannot be shared and refusing it would break correct programs: a shared writable mapping of a file on span storage is coherent between processes on one member, but a mapping on another member keeps the pages it read, even after the writer's `msync`, and Python's `multiprocessing` fails without `/dev/shm`. An exec whose path, argv, environment or working directory contains `/dev/shm` stays local with the reason `dev-shm`, so a process given a name there runs where the name exists; `TMPDIR=/dev/shm make` runs entirely on the origin. Two programs started separately that agree on a POSIX name without passing a path can still land on different members. A FIFO or a Unix socket cannot be created on span storage, so a program that binds a socket under `/tmp`, `/var/tmp` or the home directory, such as Chromium, fails.

The proof builds the agent a second time with the `spanproof` tag into `span-proof`, which adds three test-only roles the shipped binary does not have. `span-proof hub-local --agent PATH [--members 1|2] [--cpus A,B] -- COMMAND` is a hub that starts members of the agent at PATH in the same guest connected by pipes, runs COMMAND on the first member, relays frames, prints the command's output and exits with its status. Each member prints one accounting line to stderr when it stops. `wait-status` and `spawn-loop` are callers the proof places processes from.

## Protocol

Two frame kinds share the member's stdin and stdout, in the order they were written. The frames are in `frame.go` and follow the shared brief and its 2026-12-09 addendum: `hello`, `capacity`, `spawn`, `in`, `in-end`, `out`, `signal`, `exit`, `stats`, `credit` and `closed`. Every frame but `in` and `out` is one JSON object on a line, at most 4 MiB including its newline. An `in` or `out` frame is a 22-byte binary header, holding a 16-byte process ID, a stream identifier and a payload length, followed by 1 to 65,536 raw bytes. Nothing is base64. A redirected `spawn` may carry the caller's `uid`, `gid`, `groups`, `umask` and `rlimits`. A missing, null, unknown or invalid field is a protocol error, and the member exits with status 2. For the root command's `spawn`, `env` lists overrides applied in order over the member's own environment, an empty `cwd` is the member's own directory, and a bare `path` is found on the resulting `PATH`. Every other `spawn` carries the exact environment and an absolute directory. The stub and the supervisor use the same frames on their socket. A `stats` frame
includes `elapsedMs` from process start confirmation to wait completion.

Every `spawn` but the root command's names in `root` the id of the root command it descends from, and the root command's carries none. Each root command has its own exec filter and listener, so the supervisor knows which root an exec belongs to. The hub uses `root` to credit a placed process to its command and to end it with that command.

Each `spawn` names an input mode in `stdin`. Only a root command can take `stream` input. A root without input gets `null-device`. The other member opens `/dev/null` for a placed `null-device` exec or gives an `eof-pipe` exec the read end of a pipe with no writer.

## Ending a command

A member that runs as root with cgroup v2 starts each process in a cgroup of its own: on the origin one per root command, holding the command and everything it starts there, stubs included; on another member one per root, with one inside it per placed process. A `signal` frame with SIGKILL ends the process it names together with every process in its cgroup, those that left its process group or session included, through `cgroup.kill`. A SIGKILL for a root id that names no running process on a member ends what that root left there, such as a daemon whose placed parent has exited. Any other signal goes to the process group of the process it names. A stopping member ends every process it started and waits until they have exited. A command that exits normally leaves running what it left running, until it is ended or its member stops. Without cgroup v2 or the right to make a cgroup, SIGKILL reaches only the process group, and a process that left it survives until its guest stops.

A walk of `/proc/PID/task/*/children` cannot do this: `setsid` forks when its caller leads a process group, and its child is reparented to init, outside any walk from the command. In a Wasm guest a tree that left its session through `setsid` and kept forking survived a walk five times out of five, and `cgroup.kill` emptied its cgroup five times out of five.

## Flow control

Each streamed descriptor, fd 0 toward a root that accepts input and fds 1 and 2 from every process, has an allowance that starts at 1 MiB. Its sender reads only while the allowance lasts, and its receiver grants bytes back with `credit` as they leave it onward. A remote process writing to a reader that does not keep up blocks in `write`, as on a full pipe, and no member or stub holds more than about 1 MiB of a stream. When a stub cannot write a remote process's output because its reader is gone, it sends `closed`, and the member closes that descriptor of the process. Its next write fails with `EPIPE`, or kills it with `SIGPIPE`, as it would locally.

## Placement rule

An exec stays local when any of these hold:

- the exec is the root command's own exec, or a stub running its process here;
- the file is missing, not executable, neither ELF nor `#!`, or under a root that does not see `/.s`;
- the caller is in another network namespace, where the stub could not reach the supervisor's abstract socket;
- it is an `execveat` with any flag or relative to a descriptor;
- the caller is past `RLIMIT_NPROC`, so the exec would fail with `EAGAIN`;
- its path, argv, environment or cwd is not UTF-8;
- the caller supplies no argv or an empty argv[0], which the hub cannot place;
- its complete spawn frame would exceed 4 MiB including the newline or 10,000 JSON values and containers. The supervisor reports `wire-limit` before changing the caller's exec, including when `FABRIC_SPAN=remote` is set;
- its credentials do not fit the Span wire format, including more than 64 supplementary groups or a finite resource limit beyond 2^53−1. The supervisor reports `credentials-local` and does not change the caller's credentials;
- fd 0 cannot be recreated on another member: only a read-only `/dev/null` and an anonymous pipe already at EOF are eligible. A pipe with pending bytes or a writer, or a regular file whose position a parent could share, stays local even with `FABRIC_SPAN=remote`. GNU make gives its parallel jobs that do not own stdin a drained pipe. The supervisor polls the task's own open file with `pidfd_getfd` and does not read it;
- it inherits a descriptor above 2 without close-on-exec, which the other member could not give it;
- fd 1 or 2 is a pipe or socket other than those the root command was started with, so a job's pipeline stays together;
- the path is shorter than `/.s`;
- its path, argv, environment or working directory contains `/dev/shm`, which is private to each member. The supervisor checks this only once load has chosen another member, so the reasons line counts `dev-shm` for the execs it kept back and not for those that stayed by load;
- `FABRIC_SPAN=local` is the first `FABRIC_SPAN` entry in the environment the exec passes on.

Without remote capacity the supervisor continues the original syscall before reading its arguments or
descriptors and reports `no-remote-slot`. With a peer, an explicit `FABRIC_SPAN=local` skips descriptor
inspection and is not counted by load. The supervisor reads argument and environment vectors in page
batches and does not reuse their bytes across exec notifications.

Automatic placement first checks CPU availability. The origin tracks each eligible
local process through a pidfd until it exits or another exec redirects it. It samples
up to 32 of those processes every 25 ms when there is a peer and the tracked count
reaches the available vCPUs. Two consecutive observations of a single-threaded
process asleep with the same CPU ticks discount it from the estimated active load.
The remote side uses the outstanding reservations over the vCPUs advertised in
the last `capacity` frame. A free origin vCPU or a tie favors the origin.

Under pressure, Span compares projected CPU time saved with measured offload
overhead. It estimates the CPU slowdown from processes sharing vCPUs. The peer
reports elapsed execution time and CPU use. The origin subtracts the reported
elapsed time from the interval between its exec inspection and the peer's stats
arriving. The difference includes setup, dispatch and return delivery. Span keeps
a smoothed overhead estimate and adds smoothed variation to it. It tracks up to
256 command families by executable pathname. The first arguments distinguish
shell scripts, inline shell commands, BusyBox applets, and direct Python and Node
entrypoints. Python and Node script arguments do not change the family. Span
does not try to find the entrypoint behind arbitrary interpreter options.

A short local lifetime bounds useful work. A long lifetime alone does not show
how much time the process spent on CPU. A remote run that uses less than half
its elapsed time on CPU gives no evidence of useful CPU work. Span allows one
exploration at a time, with at least eight eligible exec attempts between probes.
An unknown family can probe when the origin is busy and a peer has a free vCPU.
After 64 decisions that keep a learned family local on cost under those same
conditions, it can probe again when the shared probe budget allows. Starting
the probe resets the count even if it fails. A successful probe replaces the
stale CPU estimate with the new observation.

Before the first remote exit, a burst of CPU-intensive commands can arrive
while the origin still has no overhead measurement. For CPU hints above
150 ms, Span uses 150 ms as the initial overhead estimate. This rounds up
the high end of the [Wasm pilot observations](../../demos/cluster/results/span-placement-cost-2026-12-11.json).
Hints of 150 ms or less and commands without hints still use the probe budget.
The first positive overhead measurement replaces the estimate.

The projected saving must exceed estimated overhead by 25% to start automatically
placing a known family. A family that has cleared that threshold keeps placing above
a 10% margin until it falls below it. Span reports `break-even` when the cost
model keeps a process local and counts that process toward local load.

Set `FABRIC_SPAN_COST=cpu:250ms` on a command with an expected useful CPU duration
or `FABRIC_SPAN_COST=io` on a command that should stay near its shared data. The
first matching environment entry supplies the hint. `FABRIC_SPAN=remote` skips
the output pipeline, load and cost checks and still requires a peer and eligible
process. `FABRIC_SPAN=local` keeps the process here without counting it toward load.

Each member inspects at most four exec notifications at a time across its roots.
Before substituting the stub path it checks the notification is still valid and
checks and reserves capacity under the member lock.

`/proc/self/exe` is sent as the caller's own executable, because BusyBox runs its applets that way. Any other path under `/proc` stays local.

## Build and test

`node scripts/build-span.mjs [dist]` builds `dist/span/linux-arm64/fabric-span`, the static `span-stub` and `span-start` binaries, and records every SHA-256 in `dist/span/manifest.json`. The Go build uses the `span_shim` tag to embed the ARM64 shims. Linux hosts without Go use the pinned Go image from the native VM recipe when Docker is available. Direct Linux `go build` and `go test` without that tag use the Go stub and `__start` role. This also supports local Go builds on other Linux architectures. The distributed ARM64 artifact always embeds the C programs. The binary is not in the VM image. The hub sends the binary over the member job's stdin before the first control frame.

`go test ./...` checks the frame codec and the placement rule on any host. `test/span-agent.test.mjs` runs `test/guest-proof.sh` in a native guest, and `test/rstest/federation/span-agent-wasm.test.mjs` runs it in a Wasm guest. Both need Go or Docker on Linux, and the native test also skips without a usable native VM. The proof builds `test/spawn-caller.c` statically when the host can and then checks 1,000 redirected spawns each through `posix_spawn`, `clone(CLONE_VM)` and a path in read-only memory.

For cross-host verification, build the same CLI and agent on two physical Linux ARM64 hosts, stage the same native KVM image on both, then run from the origin:

```sh
node scripts/span-two-host.mjs --build "$PWD" --listen "$ORIGIN_IPV4" \
  --peer "$PEER_SSH" --peer-build "$PEER_CHECKOUT" --peer-listen "$PEER_IPV4" \
  --out ./span-two-host-run
```

Use non-loopback addresses on a shared wired link. SSH from the origin to the peer must work without a prompt; `--peer-node` can name the peer's Node executable when it is not on the noninteractive PATH. The harness pins the `arm64` image on both hosts; use `--image-variant arm64-64k` to test that image instead. It hashes the selected image, CLI, agent and Linux ARM64 transport helpers on both hosts. It starts temporary providers, records guest placement and transfer endpoints, and reports cleanup separately without changing installed services.

The probes check stdin ownership and descriptor type, next-command progress during orphaned output, and the SHA-256 of 200,000 flushed lines. A separate teardown probe kills one origin stub and checks its peer's process exit and reaping. The default placement probe keeps a burst of workers live together and checks placement by load without forcing it. Timings are observations, not pass/fail thresholds.

For the persistent-session proof, add `--persistent-probe native/span/test/two-host/persistent.mjs`.
It verifies on the still-running peer that aborting a command kills its detached descendant and does not
kill a process belonging to an earlier command. To also exercise a representative shared-file workload,
pass `--workload-archive /path/to/source.tar`; twelve workers compress the archive by default placement
and the origin independently decompresses and verifies all twelve outputs against the host's source digest.

## What it does not do

- It does not place an exec that BusyBox ash runs inside the shell without exec'ing. The native guest's ash does that for some applets named without a path, such as `sleep`, `cat`, `head` and `sha256sum`.
- An EOF pipe on another member is a new pipe: a process that later reopens the original pipe for writing through `/proc` reaches nobody.
- It reports a remote process's exit once its stdout and stderr reach end of file. A background descendant that keeps them open delays the exit.
- A remote process starts with default signal dispositions. The stub does not forward a signal that its own process started with ignored.
- `/proc/PID/exe` of a stub names `/.s`.
- The supervisor needs root in the guest to mount `/.s`. Without it every exec runs locally.
- A span started inside a span runs all its execs where they are. The outer span keeps placing processes. A program inside a span cannot install its own seccomp listener, since the kernel allows one per filter tree and fails the second with `EBUSY`.
- When the member that runs the supervisor dies, every later exec in its tree fails with `ENOSYS`, since the kernel answers a notification without a listener that way. In a span the member is its guest job, so its death ends the job.
- The ARM64 stub and credential trampoline are static C binaries built by `scripts/build-span.mjs`; `scripts/build-native.mjs` runs that build, and `span/manifest.json` publishes their digests. The Go member embeds the two binaries so the FUSE stub and exec trampoline match the agent. The C stub uses three tasks, including two descriptor writer threads. The single-host comparison records stub and member process measurements. The old Go stub held about 7.5 MB RSS and six to eight tasks per process and could fail when `RLIMIT_NPROC` had no room for Go threads.
- A remote process's stdout and stderr are separate pipes, so with `2>&1` their order across the two is lost.
- A spawn has no deadline. A hub that never answers holds the caller until the member stops.
- The export owner places each append write at EOF. A large guest write can span multiple 9P writes, and other members can append between those writes.
