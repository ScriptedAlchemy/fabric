# Run host commands in worktrees on several machines

`fabric shell` sends each line you type to the machine that owns the current workspace directory and runs it there with `/bin/sh -c`, as that machine's OS user. No guest starts, so the command has the host's tools, files and network. Use it to drive worktrees on several machines from one terminal. Pick [Span](../span.md) or [fleet jobs](fleet-jobs.md) when the work should run in guests.

| To get | Use | Each line runs |
| --- | --- | --- |
| A shell on one host | `ssh HOST` | On that host, as your user, with its state kept between lines |
| A shell in a guest | `fabric run --no-project --stdin -- sh`, `fabric span --stdin -- sh` | Inside a guest |
| One terminal over several worktrees | `fabric shell` | As a fresh host process on the worktree's owner, as that owner's user |

> [!WARNING]
> An approved caller runs commands with the destination user's permissions. The workspace path picks the machine and the starting directory. It does not confine what a command can read or write. Approve only callers you would give a shell on that machine.

The session below ran on December 14, 2026, at Fabric `19ec728b`, on two GX10s: alpha on `node-alpha` and beta on `node-beta`. Each held its own copy of [T3 Code](https://github.com/pingdotgg/t3code) at `1aeee2d7` with dependencies installed. It is a functional check, so this page gives no times.

## Declare the worktrees

Each provider names its worktree with `--workspace NAME=DIR` and an absolute directory. It appears in the shell as `/workspace/NAME`. For a new [enrollment](providers.md#enroll-a-second-machine), add the flag as shown below. On already enrolled machines, stop each provider and restart it in the same `FABRIC_HOME` with the added flag. Omit `--invite-file lab.invite` on beta because it has already joined.

```sh
fabric up --fabric-name lab --name alpha --no-announce --memory-floor-mib 20480 --workspace "t3=$HOME/src/t3code"
fabric join --name beta --invite-file lab.invite --no-announce --memory-floor-mib 20480 --workspace "t3b=$HOME/src/t3code"
```

## Approve the caller

A provider runs its own workspace commands without approval. Before approval, a line from alpha to beta is refused and the command exits nonzero:

```sh
printf 'hostname\n' | fabric shell --cwd /workspace/t3b
```

```text
fabric: beta (SHA256:65b1…10db) denied workspace commands. Run `fabric approve SHA256:d98a…6d54 --workspace-commands` on beta.
```

On beta, run the command the refusal names, with alpha's full ID. It printed `Approved SHA256:d98a…6d54 for workspace commands on this provider`, and the approval survives restarts of beta:

```sh
ALPHA_ID=$(fabric ls | awk '$1 == "alpha" {print $3}')
fabric approve "$ALPHA_ID" --workspace-commands
```

## Test both worktrees at once

On alpha, run `work=$(mktemp -d "$HOME/fabric-shell.XXXXXX") && cd "$work"` to work in a new private directory, and save these lines there as `both.txt`. A `cd /workspace/NAME` line moves the shell to another machine, so it stands alone. The `cd` inside the next line runs in the host's `sh`.

```text
cd /workspace/t3
cd packages/contracts && ../../node_modules/.bin/vp test run --config ../../vite.config.ts --dir . --maxWorkers 2 &
cd /workspace/t3b
cd packages/shared && ../../node_modules/.bin/vp test run --config ../../vite.config.ts --dir . --maxWorkers 2 &
wait
```

Run them and check the status before you read the output:

```sh
status=0
fabric shell --cpus 2 --report-fd 3 3>receipts.txt <both.txt >both.out 2>both.err || status=$?
echo "shell exit $status"
if test "$status" = 0; then grep -h 'Tests ' both.out; else (exit "$status"); fi
```

```text
shell exit 0
      Tests  142 passed (142)
      Tests  1288 passed | 2 skipped (1290)
```

- `wait` with no job number waits for every background job and returns the first nonzero status, so a failure in either worktree fails the shell. `wait %1` followed by `wait %2` would report only the last one.
- `receipts.txt` holds one receipt per job. Alpha's names `alpha` with `"cwd":"/workspace/t3"` and beta's names `beta` with `"cwd":"/workspace/t3b"`. Both say `"backend":{"kind":"process","cost":"host-user",…}`, which means a host process as the provider's user.
- Lines for one machine run in order. Lines for different machines run at once. `--cpus 2` reserves two of the owner's job CPUs for each line, and `--maxWorkers 2` keeps each test run to two workers.
- With piped input the shell prints no prompt. In a terminal it prints a banner, a prompt and `[1] exit 0 …` after `wait`. It also takes `workspaces`, `pwd`, `jobs` and `kill %N`.

## Revoke access

On beta, revoke alpha. It printed `Revoked SHA256:d98a…6d54 for workspace commands on this provider`, and the next line from alpha to `/workspace/t3b` was refused with the same message as before approval:

```sh
fabric revoke "$ALPHA_ID" --workspace-commands
```

## Stop and clean up

In an interactive shell, type `exit` to stop the background jobs the shell started and end it. Ctrl-D waits for those jobs to finish, then ends the shell. Run `cd && rm -r "$work"` to remove the files, then stop the providers as [Providers](providers.md#stop-and-clean-up) describes. [Two-worktree demo on one machine](../../demos/workspace/README.md) · [Run a workspace process from a program](../../demos/fabric/workspace-shell.md#stream-a-workspace-process-with-runjob)
