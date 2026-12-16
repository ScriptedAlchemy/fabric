# Named guest environments

An environment keeps a Linux guest running between commands. The submitting machine stores the workspace under its private `FABRIC_HOME`. The chosen provider gets a writable export of that copy while the guest runs.

## Run a first command

Run `fabric status` to check that the submitting machine has a running provider. Try the stock guest with an empty workspace.

```sh
fabric env create dev
fabric env start dev
fabric env exec dev -- sh -c 'echo hello > greeting'
fabric env exec dev -- cat greeting
fabric env shell dev
```

Type `exit` to leave the shell. The guest stays up. Each command starts in `/workspace` with a fresh process environment. Shell variables and changes of working directory last only inside that shell. Commands on a single guest run one at a time, so an open shell holds up later commands.

```sh
fabric env list
fabric env stop dev
fabric env read dev greeting
printf '%s\n' 'hello again' | fabric env write dev greeting
fabric env resume dev
fabric env exec dev -- cat greeting
fabric env stop dev
```

The first `exec` or `shell` also starts a stopped guest. Both `start` and `resume` reuse a running guest. After a stop they boot a fresh guest with the saved configuration and workspace. Stopping ends its processes, releases CPU and memory, and withdraws the export.

Write files you want to keep in `/workspace`. The guest root is read-only. The command user's home, `/tmp` and `/var/tmp` are writable for the session. Their contents and running processes are lost on stop. For private IPC, native guests also have `/span-local`.

## Choose a workspace and provider

Names start with a lowercase letter and can contain up to 48 lowercase letters, digits and hyphens. Run the following from a project directory, replacing `alpha` with a ready provider name or ID.

```sh
fabric env create build --from . --on alpha --image node:24-bookworm
fabric env exec build -- npm test
fabric env exec build --stdin -- cat < package.json
fabric env stop build
```

`--from` copies the directory, including hidden files. Check the contents before sharing them with the provider. Keep the source unchanged until creation finishes. Edits in the guest stay in the copy. Omit `--from` for an empty workspace and `--on` for the enrolled provider on the submitting machine.

Choose `--backend wasm` or `--backend native-vm` to require a backend. A custom image needs the native backend, a supported ARM64 provider and Docker on the submitting machine. An interactive shell also needs `/bin/sh` in the image. Use `--cpus` and `--memory-mib` to request a guest size at creation. Wasm guests take at most 2048 MiB.

`fabric env create dev --idle-timeout 10m` stops a running guest after 10 minutes without an exec or shell. The timer starts when the guest is ready and after the last command settles. Active or queued commands and an open terminal keep it alive; status checks do not reset it. A timeout uses the same graceful stop and export release as `fabric env stop`, and the saved workspace remains available for `fabric env resume`. Omit `--idle-timeout` to keep the guest running until explicitly stopped.

Guests default to `--network isolated`. `fabric env create dev --network direct` gives the guest outbound access to networks accessible to its provider's host; a native guest gets a NAT interface, default route and resolver in its private overlay, and a Wasm guest uses host sockets. Direct networking needs the selected provider's approval: choose a provider started with `--allow-guest-network` (or start the local provider with it when `--on` is omitted). The check happens when the guest starts, so `start`, `exec` or `shell` refuses before publishing the workspace export or booting a guest if that provider has not opted in; a provider also refuses a direct job before reservation, work disk allocation or boot. Configuring an environment with `--network direct` does not by itself start a guest; a missing approval does not fail `create`. Snapshots and forks keep the configured network, and environment jobs record it.

## Input, output and files

- `exec` forwards arguments after `--` and returns the guest command's exit status. Use `--stdin` to stream input. Otherwise the command sees EOF.
- `shell` connects a controlling pseudo-terminal when both input and output are terminals. Window resizes and control keys reach the guest. Piped input runs a non-interactive shell. For trusted host commands, use the separate `fabric shell` workflow.
- Both commands print a job ID on stderr. Use `fabric logs JOB` for recorded output, `fabric inspect JOB` for exit and resource details, and `fabric cancel JOB` to interrupt a command. Terminal output can include echoed input. To separate the job ID from guest stderr, use `fabric env exec build --report-fd 3 -- npm test 3>report.txt`.
- While stopped, `read` and `write` transfer raw bytes. Use a relative file path under `/workspace` with an existing parent directory. Paths through symlinks are refused. A write replaces one directory entry after input finishes. Other hard links keep the previous contents.

## Snapshots and forks

```sh
fabric env snapshot build green
fabric env fork green experiment
fabric env exec experiment -- npm test
fabric env list --json
```

Stop the environment before taking a snapshot. It captures the workspace and guest configuration, including the image, backend, size, network and idle timeout. Each fork gets its own writable copy. Copies retain symlinks, hard links and file modes and use filesystem clones when available. The image reference is saved as supplied. Pin it by digest to keep the same toolchain across starts and forks.

```sh
fabric env stop experiment
fabric env remove experiment
fabric env remove-snapshot green
```

Removal permanently deletes the named workspace or snapshot. The source project and other forks keep their own files. `list --json` includes both environments and snapshots.

## Recover an interrupted environment

If a provider disappears or a command loses its connection before confirming exit, `fabric inspect JOB` reports `unknown`. The command may already have written files. Fabric does not replay it. Run `fabric env list`.

1. If the environment is `interrupted`, check `fabric status` and restore the submitting machine's provider with the same `FABRIC_HOME`.
2. Run `fabric env stop NAME` to withdraw the workspace and scratch exports and remove the recorded session scratch. If withdrawal cannot be confirmed, Fabric keeps the workspace locked. Retry `stop` after restoring the provider. Scratch from older sessions without an ownership record is left in place.
3. When the state is `stopped`, use `fabric env read NAME PATH` to check the result. Run `fabric env resume NAME` when ready. Confirm the effects of the earlier command before running it again.
