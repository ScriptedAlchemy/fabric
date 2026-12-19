# Tour: every mode on one machine

This tour runs two providers, alpha and beta, on one machine. Open every terminal in the same empty directory. For real projects on real machines, read [a day with Fabric](day-to-day.md).

| Terminal | Runs |
| --- | --- |
| 1 | The seed provider, alpha |
| 2 | The joining provider, beta |
| 3 | Every other command |
| 4 | `fabric share`, in [Share a directory](#share-a-directory) |

- Put the installed `fabric` bin on each terminal's `PATH`. For a built checkout, run `export PATH="/path/to/checkout/node_modules/.bin:$PATH"`.
- Alpha and beta each use their own `FABRIC_HOME` and listen on loopback.
- `test/tour.test.mjs` runs every command on this page.
- Each step has a longer version in the [operator walkthroughs](operators/README.md).

In terminal 3, create the inputs for the tour:

```sh
mkdir alpha beta fixtures
echo 'echo built alpha' > alpha/build.sh
echo 'echo built beta' > beta/build.sh
printf 'fabric\n' > fixtures/input.bin
printf 'uname -sm\necho hello from the fleet\nprintf fabric | sha256sum\n' > jobs.txt
```

## More machines

**Terminal 1 (alpha).** Start the seed and leave it running.

```sh
FABRIC_HOME=$PWD/.a fabric up --fabric-name lab --name alpha --listen 127.0.0.1:47401 --no-announce --workspace "alpha=$PWD/alpha"
```

**Terminal 3 (commands).** Once alpha prints its provider ID, create a one-use invite. It expires after ten minutes.

```sh
FABRIC_HOME=$PWD/.a fabric invite --out lab.invite
```

**Terminal 2 (beta).** Join with the invite and leave beta running.

```sh
FABRIC_HOME=$PWD/.b fabric join --name beta --invite-file lab.invite --listen 127.0.0.1:47402 --no-announce --workspace "beta=$PWD/beta"
```

**Terminal 3.** Once beta prints its provider ID, list both members. Use this terminal for the batch and shell examples below.

```sh
FABRIC_HOME=$PWD/.a fabric ls
```

Each provider prints `Fabric lab provider NAME SHA256:… at https://…` when ready. `fabric ls` lists every provider that passed its TLS identity check and capability probe:

```text
PROVIDER  STATE  ID  BACKENDS
alpha  ready  SHA256:0648007f…83b9  wasm,native-vm,process
beta  ready  SHA256:6e0d7cbc…248b  wasm,native-vm,process
```

- A provider lists `native-vm` only when its native VM probe passes.
- `fabric approve ID --workspace-commands` and `fabric revoke ID` grant and remove access. Every provider runs its own workspace commands without an approval.

[Providers walkthrough](operators/providers.md) · [Enrollment, restarts and routed networks](../demos/fabric/MEMBERSHIP.md)

<details>
<summary>Links and routes between providers</summary>

`fabric doctor` lists TCP and RoCEv2 on local links and explains when RoCEv2 is unavailable. `fabric ls` shows each reachable provider's link declaration and selected route, the local provider included, and says why a route has no round trip. `fabric route PROVIDER` prints the selected route and ordered candidates as JSON. It accepts a provider name or ID. A RoCEv2 route includes the local address, remote address and local verbs device. A TCP route includes its URL.

Roots and mounted exports prefer shared RoCEv2. Pinned TLS uses TCP. Within either transport, Fabric orders links by the estimated time to carry one 1 MiB frame. The estimate is the measured round trip plus the frame at the link's declared speed, so capacity decides between links whose round trips are equal. A link of unknown speed counts as 1 Gb/s. The TCP probe times one connection handshake from the calling process. That figure includes the wait for the process's event loop, so a busy process reads high. Every candidate is timed in the same turn, which keeps the wait common to them. The RoCEv2 probe averages four one-byte round trips after the queue pair connects. Selection waits up to 4 ms for the first samples and caches later samples as they arrive. Links with no sample follow the sampled ones in order of advertised speed, and the main address stays as a fallback. `fabric ls` and `fabric route` print each candidate's round trip and frame estimate. A failed setup can try another candidate. A failed request after dispatch ends that request.

</details>

## A batch

```sh
FABRIC_HOME=$PWD/.a fabric run --no-project --preset fleet -- uname -sm
FABRIC_HOME=$PWD/.a fabric batch jobs.txt --deadline 30s
```

The fleet run prints `Linux aarch64` on an ARM64 guest. Its last line, on stderr, gives the guest's exit status, the provider and the backend, such as `fabric: exit 0 · beta native-vm · 1.4 s · fabric explain 3f9c2a1b`. Either provider can take the job, including alpha, the one you submit from. `fabric inspect 3f9c2a1b --json` shows the full receipt.

Each line of `jobs.txt` is one guest shell command or one JSON job. When every job has finished, the batch prints each job's status line in input order. Each output line follows its job with the job number, the provider and the stream. A summary comes last:

```text
#1 exit 0 · alpha · native-vm · receipt {…}
#1 alpha stdout | Linux aarch64
#2 exit 0 · beta · native-vm · receipt {…}
#2 beta stdout | hello from the fleet
#3 exit 0 · alpha · native-vm · receipt {…}
#3 alpha stdout | ad2a542c84c7060f1f2ec92f6f7d2d675cf1fc8b47e0c75071d86380efabbb53  -
3 done, 0 failed, 0 queued · 0.65 s
```

- On a provider without a usable native VM, the line says `wasm` and the receipt carries `fallback` with the reason.
- `--json` writes each job's outcome as one JSON line.
- Exit zero means every job finished successfully. A lost or unknown job is never replayed.

[Fleet run and batch walkthrough](operators/fleet-jobs.md) · [File format and a provider that joins mid-batch](../demos/fleet/README.md)

## One command across guests

```sh
FABRIC_HOME=$PWD/.a fabric span --provider alpha --provider beta --origin alpha --backend wasm --cpus 1 --memory-mib 128 -- sh -c 'printf "hello from span\n"'
```

```text
hello from span
```

The command starts in alpha's guest. Its last line ends `processes on 1 of 2 providers`, because this command starts no child. The receipt, from `fabric inspect JOB --json` or `--report-fd`, lists both members, with `"processes":1` for alpha and `"processes":0` for beta. To count vCPUs and see placed processes, use the [receipt helper](span.md#count-the-cores).

- Native span members use ARM64 guests.
- An image needs a POSIX shell, the bootstrap utilities and a writable `/tmp`. Remote placement needs the guest agent to run as root.
- On a live export, ordinary Span reads and writes go to the owner. Guests can cache mapped pages and read-only snapshots. A file one member finished writing reads in full on another member at its next open. A Wasm guest outside a span caches names, attributes and pages of a mount for up to a second.

A Node program imports the span from the Fabric remote and keeps its guests booted between commands.
Save this as `span.mjs` in a project where Fabric is installed:

```js
import { loadNodeRemote } from "@fabric/client/node";
import { manifestUrl } from "@fabric/cli";

const { openSpan } = await loadNodeRemote(manifestUrl(), "span");
await using span = await openSpan({ providers: ["alpha", "beta"], backend: "wasm", cpus: 1, memoryMiB: 1024 });
const jobs = await span.run("sh", ["-c", "for i in 1 2 3 4 5 6 7 8; do sh -c 'echo $0' $i & done; wait"]);
console.log(jobs.exitCode, jobs.stdout.split("\n").filter(Boolean).sort().join(" "));
const again = await span.run("uname", ["-m"]);
console.log(again.stdout.trim(), span.members.map(member => member.provider.name).join(" "));
```

```sh
FABRIC_HOME=$PWD/.a node span.mjs
```

```text
0 1 2 3 4 5 6 7 8
aarch64 alpha beta
```

<details>
<summary><code>openSpan</code> and <code>run</code> options</summary>

`openSpan` takes the options of `fabric span`: providers, origin, vCPUs and memory per member, backend, an image or root, and mounts. It resolves once every member has booted. `run` takes a command, its arguments, `stdin`, `env`, `cwd`, `onStdout`, `onStderr` and `signal`. An async `stdin` that has not finished gets `return` when the command ends, even while it waits for its next chunk.

`run` returns the exit code or signal, the output and a record for the root and for each process started on another member that had exited when the command ended. A process still running then appears only in the report `close` returns. Collected output keeps the first 1,048,576 characters of each stream, or one fewer rather than half a character, and `truncated` says when it was cut. It keeps a leading byte order mark.

A callback's promise holds the command's writes and `run` until it settles. An abort or `close` does not wait for it. An aborted command's remaining output is discarded and its callback is not called again. A callback that throws kills its command, and `run` rejects with its error.

Commands run one at a time. A command ends when its process has exited and nothing holds its output open. A process it leaves running with its output elsewhere keeps running into later commands. If that process starts a placed process during a later command, the placed process still belongs to the earlier command. It is recorded in the span report, not attributed to or killed with the later command.

Aborting `run` kills the command's root and outstanding placed processes, and waits for their exits. The member uses cgroup v2 when available so that the kill reaches descendants that changed process groups or sessions. Without cgroup v2, the kill falls back to the process group. `close` waits for the running command, ends every guest and returns the report.

A browser page cannot open a span, because the `fabric open` API submits only single fleet jobs and only for its own page. The [span demo](../demos/span/README.md) runs 40 jobs across two members with five vCPUs each. To measure Span, see [Run a comparison](reference.md#run-a-comparison).

</details>

## One shell across worktrees

`fabric shell` is a line-based shell. It sends each line to the machine that owns the current workspace and runs it there as a host process under `/bin/sh`. No guest starts.

- The shell keeps the working directory and the job list. Variables, terminal state and files stay on each machine.
- Each destination's operator approves the caller first. A provider runs its own workspace commands without an approval, so here only beta approves alpha.

```sh
ALPHA_ID=$(FABRIC_HOME=$PWD/.b fabric ls | awk '$1 == "alpha" {print $3}')
FABRIC_HOME=$PWD/.b fabric approve "$ALPHA_ID" --workspace-commands
FABRIC_HOME=$PWD/.a fabric shell
```

Type these lines into the Fabric shell. After the final refusal, press Ctrl-D to return to terminal 3:

```text
workspaces
cd /workspace/alpha
sh build.sh &
cd /workspace/beta
sh build.sh &
jobs
wait
cd /tmp
```

With piped input, the shell prints the following. `jobs` lists the two background builds, one on each provider, with `0` in place of `running` for a build that already finished. The last line is a refusal on stderr, because no provider owns `/tmp`. The shell then exits with status 1, the status of its last line.

```text
alpha
beta
[1] running /workspace/alpha sh build.sh
[2] running /workspace/beta sh build.sh
built alpha
built beta
fabric: /tmp belongs to no workspace. Workspaces: /workspace/alpha, /workspace/beta.
```

In a terminal, the shell also prints a banner, a prompt such as `alpha@alpha:/workspace/alpha$`, a `[1] alpha` line when a job starts and a `[1] exit 0 …` line after `wait`.

[Workspace shell walkthrough](operators/workspace-shell.md) · [Two-worktree demo](../demos/workspace/README.md) · [Provider setup on two machines](../demos/fabric/workspace-shell.md)

## Share a directory

The machine that owns a directory exports it. Guest jobs mount it with a grant that the exporting provider issues for each job. Joining a fabric grants no files.

In terminal 4, in the same directory, start the foreground share command:

```sh
BETA_ID=$(FABRIC_HOME=$PWD/.a fabric ls | awk '$1 == "beta" {print $3}')
FABRIC_HOME=$PWD/.a fabric share ./fixtures --as fixtures --allow "$BETA_ID" --mode rw
```

Back in terminal 3, read the file, withdraw the export, and try reading it again:

```sh
FABRIC_HOME=$PWD/.a fabric run --preset fleet --mount fixtures:/work:ro -- sha256sum /work/input.bin
FABRIC_HOME=$PWD/.a fabric unshare fixtures
FABRIC_HOME=$PWD/.a fabric run --preset fleet --mount fixtures:/work:ro -- sha256sum /work/input.bin
```

The share command in terminal 4 prints the exporter's ID and the IDs that `--allow` adds:

```text
Mount grants are issued to SHA256:0648007f…83b9, SHA256:6e0d7cbc…248b. Each job gets its own grant, valid for that job only.
```

The first run prints `b61615b47ab1b62743b0642135c062e870cd335de57a22ebe88487911ebac4ef  /work/input.bin` from a guest on whichever provider fleet placement chose. After `fabric unshare`, the `fabric share` process exits. The second run is refused, ends with a `fabric: refused` line and exits with status 1:

```text
fabric: refused · mount-denied · unknown export fixtures
```

[Share, snapshot and revoke walkthrough](operators/share-and-snapshots.md)

<details>
<summary>Grants, locks and snapshot exports</summary>

The exporting provider always receives grants for its own export. `--allow ID` adds one more recipient each time it is given, and `--allow-all-members` adds every member. Fleet placement sends a mount job only to a provider that receives grants for every export the job mounts. When no ready provider does, the job is refused with `mount-denied` before it is submitted, and the message names the providers that may mount. A workspace command cannot mount an export. Fabric coordinates advisory record locks at the export owner. The [share demo](../demos/share/README.md) lists what the checks cover.

Publish stable inputs with `fabric share DIR --as NAME --snapshot`. Keep the source unchanged until the share prints a snapshot ID. Copying is not atomic against writes. Pass `--mount NAME@SNAPSHOT:/inputs` to a fleet run or span, set `snapshot` on a batch mount, or use `openSpan({ mounts: [{ export: NAME, at: "/inputs", snapshot: SNAPSHOT }] })`. Each guest mounts that version read-only and caches its metadata and file pages. Job and Span member receipts include the snapshot ID. Keep outputs on a writable mount. To publish new bytes alongside an existing snapshot, share the directory again under a new name and use the new ID. The provider stores the copy under `FABRIC_HOME`, removes it when the share ends, and reclaims copies abandoned by a crash on its next start. A share cannot contain or be inside the private snapshot store.

</details>

## The browser

```sh
FABRIC_HOME=$PWD/.a fabric open
```

Chromium opens a loopback page with a command box.

- Each submission boots a fresh Wasm Linux guest in the tab and shows its output and receipt.
- Because alpha runs a provider with this `FABRIC_HOME`, the page also lists the providers and runs a command on the fleet or in a workspace through alpha.
- The printed URL carries a per-session token in its fragment. The page's API refuses a request without that token or from another origin.
- `--no-browser` prints the URL, `http://127.0.0.1:PORT/?guest#session=TOKEN`, and leaves the server running.

[Browser walkthrough](operators/browser.md) · [Browser demo](../demos/browser/README.md) · [Own a browser guest with an Effect scope](../packages/client/README.md#use-a-browser-guest-from-effect)

To stop, press Ctrl-C in the terminal running `fabric open`, then in beta's and alpha's terminals. The walkthrough keeps its membership files in `.a` and `.b` inside the example directory. For providers on different machines, follow the [network enrollment guide](../demos/fabric/MEMBERSHIP.md).

## Trust

Fabric grants each kind of access separately.

| Access | Granted by |
| --- | --- |
| Whose code a consumer loads | The consumer's pins |
| Run guest jobs on the fabric | An invite from the seed |
| Run host commands in a workspace | That destination's operator, with `fabric approve` |
| Mount a directory | The exporting provider, with `fabric share` |

[Scope and command for each grant](operators/README.md#grant-only-what-a-step-needs)
