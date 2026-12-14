# Drive several worktrees from one shell

`fabric shell` is a line-based shell. It sends each line to the machine that owns the current workspace directory and runs it there with `/bin/sh -c`, as that machine's OS user. No guest starts.

```mermaid
flowchart LR
  shell["fabric shell on alpha"] -->|cd /workspace/alpha| a["alpha runs sh build.sh"]
  shell -->|cd /workspace/beta| b["beta runs sh build.sh"]
```

| The shell keeps | Each machine keeps |
| --- | --- |
| The working directory and the job list | Shell variables, terminal state and files. Each line starts a fresh process. |

For a shell inside a guest, use `fabric run --stdin -- sh`. For a shell on a host, use `ssh`. [Host shell and guest shell](../span.md#a-shell-in-a-span)

## What you need

- The [two-provider lab](providers.md#start-a-two-provider-lab-on-one-machine). Each provider declares its directory with `--workspace NAME=DIR`, which appears in the shell as `/workspace/NAME`.
- An approval from every destination except the caller's own provider. A provider runs its own workspace commands without one.

> [!WARNING]
> An approved caller runs commands with the destination user's permissions. The workspace path picks the owner and the starting directory. It does not confine what a command can read or write. Approve only callers you would give a shell on that machine.

## Approve the caller

In terminal 3, approve alpha on beta:

```sh
ALPHA_ID=$(FABRIC_HOME=$PWD/.b fabric ls | awk '$1 == "alpha" {print $3}')
FABRIC_HOME=$PWD/.b fabric approve "$ALPHA_ID" --workspace-commands
```

It prints `Approved SHA256:… for workspace commands on this provider`. The approval survives restarts of beta.

## Run commands on both machines

Open the shell from alpha:

```sh
FABRIC_HOME=$PWD/.a fabric shell
```

Type these lines into the Fabric shell:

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

With piped input, the shell prints the following. `jobs` lists one background build on each provider. The last line is a refusal on stderr, because no provider owns `/tmp`.

```text
alpha
beta
[1] running /workspace/alpha sh build.sh
[2] running /workspace/beta sh build.sh
built alpha
built beta
fabric: /tmp belongs to no workspace. Workspaces: /workspace/alpha, /workspace/beta.
```

- If a build finishes before `jobs` runs, its row shows its exit code in place of `running`.
- In a terminal, the shell also prints a banner, a prompt such as `alpha@alpha:/workspace/alpha$`, a `[1] alpha` line when a job starts and a `[1] exit 0 …` line after `wait`.
- The shell exits with the status of its last line. After the refused `cd /tmp`, it exits with status 1.

| In the Fabric shell | Does |
| --- | --- |
| `workspaces` | Lists the claimed workspaces |
| `cd /workspace/NAME`, `pwd` | Selects or prints the working directory, and with it the owner |
| `COMMAND &` | Submits a background job |
| `jobs`, `wait %1`, `kill %1` | Lists jobs, waits for one or cancels one |
| Ctrl-C | Cancels the foreground command |
| `exit` or Ctrl-D | Stops background jobs and leaves the shell |

Lines accept pipelines and redirection. If a destination refuses access, the message gives the exact approval command for its operator.

## Remove access

```sh
FABRIC_HOME=$PWD/.b fabric revoke "$ALPHA_ID" --workspace-commands
```

The next line alpha sends to `/workspace/beta` is refused.

## Stop and clean up

Type `exit` or press Ctrl-D. The shell stops its background jobs, including services you started with `&`. Stop the lab as the [providers page](providers.md#stop-and-clean-up) describes.

## Go further

- `node demos/workspace/smoke.mjs` builds TypeScript in two Git worktrees through one shell on loopback providers. [Two-worktree demo](../../demos/workspace/README.md)
- [Set up the shell on two machines](../../demos/fabric/workspace-shell.md).
- `discoveredWorkspace` and `PeerJobClient` submit the same process jobs from a program. [Stream a workspace process](../../demos/fabric/workspace-shell.md#stream-a-workspace-process-with-runjob)
- `fabric bench workspace --local-providers 2 --rounds 3` runs a 24-build queue on loopback providers from the checkout.
