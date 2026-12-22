# Named guest environments

An environment keeps a Linux guest running between commands. Your submitting machine owns the files and the guest session. Keep it online. Start with a running [Fabric provider](setup.md).

Pick the workspace by where you want edits to land.

| Workspace | Create it with | Edits land in |
| --- | --- | --- |
| Main checkout or ordinary directory | `fabric dev` | The directory you ran it from |
| Linked Git worktree | `fabric dev` | A private Git import. Run `fabric env path NAME` to locate it. |
| Private Git branch | `fabric env create pr-a --git . --base origin/main --fleet --image IMAGE` | A copy under your Fabric home on this machine. `fabric env path pr-a` prints it. |
| Private copy of a directory | `fabric env create build --from .` | A copy under your Fabric home on this machine |
| Empty | `fabric env create dev` | A new directory under your Fabric home on this machine |

Every environment runs on the Span runtime, even with one member. The native Span agent runs on ARM64 providers today, so a native environment guest needs an ARM64 provider. On an x86-64 provider an environment without an image runs in the Wasm guest. Add `--requires arm` with `--fleet` or `--span` to pick by [requirement terms](placement.md#requirement-terms). For a one-shot job on x86-64, use `fabric on x64 -- COMMAND`.

## A day in one repository

This recipe uses a repository named `app` with an `npm` project. Run each host command from the repository root on the machine that owns the checkout.

1. Open a Linux shell in the checkout.

   ```sh
   fabric dev app --image node:24-bookworm --allow-dispatch --forward 5173 --idle-timeout 30m
   ```

   The first use runs the guest on this machine's provider. Add `--fleet` to let the fleet pick one provider, or `--span` to spread child processes over several. Fabric saves that choice and the other options with the environment, so later `fabric dev app` calls need no options. Without a name, `fabric dev` derives one from the directory, such as `dev-app-3f9c1a2b7`, and finds the same environment from that directory again. `fabric env list` prints the name. `--forward` is explained in step 2 and `--allow-dispatch` in step 4.

2. This example assumes a Vite project with its npm packages cached for offline use in the guest image. For a first install with network access, use an approved provider, add `--network direct` at creation and omit `--offline`. Work in the shell. Your editor and the guest see the same files.

   ```sh
   npm ci --offline
   npm run dev -- --host 127.0.0.1 --port 5173 &
   ```

   Open `http://127.0.0.1:5173/` in a browser on the machine that owns the checkout. `--forward 5173` listens on `127.0.0.1:5173` on that machine and connects each TCP connection to `127.0.0.1:5173` inside the guest. Use `--forward 8080:5173` to listen on host port 8080 instead, and repeat the option for more ports. See [Forward a guest port](#forward-a-guest-port) for the limits.

3. Step away and come back. Press `Ctrl-]` to detach, or close the terminal. The shell and its background processes keep running. Run `fabric dev app` again to reattach to the same shell. Fabric keeps the most recent output from while you were away and prints it first, up to 256 KiB or 256 output frames, whichever fills first. A dropped connection detaches the same way.

   Reattachment needs an interactive terminal on both ends. A shell with piped input and `fabric env exec` run once and end with their command. While the shell is held, attached or detached, `fabric env exec app` is refused. Run checks instead. To stop an interactive shell and its guest, use `fabric env stop app`. An attachment job cannot be stopped with `fabric cancel`.

4. Run a check beside the shell, from a second terminal on the host.

   ```sh
   fabric env check app -- npm test
   ```

   A check boots its own native guest, reads the live checkout and throws its writes away. From inside the shell of an environment created with `--allow-dispatch`, `fabric on` sends the same kind of check.

   ```sh
   fabric on arm host=linux -- npm test
   ```

   The guest sends only the requirement terms and the command's arguments. The host runs `fabric env check app --requires arm,host=linux -- npm test` with its own enrollment, so the guest holds no credentials. The check reads the workspace root in a separate native guest, on any matching provider, inside or outside the environment's Span. One `fabric on` runs at a time per shell. It is unavailable in a piped shell and in `fabric env exec`. It cannot reach a host workspace or macOS tools. An environment created with a [CUDA grant](#send-cuda-work-from-the-shell) can also run `fabric on cuda -- COMMAND` in one host workspace.

5. Pin what a check read. Before a release build or a bisect step, name the Git base and the files you expect.

   ```sh
   fabric env check app --base origin/main --expect package-lock.json=SHA256 -- npm test
   fabric explain last
   ```

   Replace `SHA256` with the digest from `sha256sum package-lock.json`. Repeat `--expect PATH=SHA256` for more files. With `--base`, or in a `--git` environment, the host records each root's HEAD, base, index and the metadata of its tracked and unignored untracked files before the check. The guest refuses to start when its HEAD or base differs. The host reads everything again after the check. A missing Git ref records an `incomplete` check. A mismatched `--expect` file records a `stale` check. Both refuse the command before dispatch. A mismatch between samples fails it as `stale`, and `fabric explain` prints `Check inputs: verified` only when both reads agree. The two reads are samples of a live directory, and neither is atomic. An edit that lands and is reverted between them goes unseen, and ignored directories such as `node_modules` are not read. A verified check covers the sampled Git state, file metadata and declared digests. It cannot establish where an artifact came from.

6. End the day.

   ```sh
   fabric env stop app
   ```

   Stopping ends the shell, its processes and the guest's temporary files. Your files stay in the checkout. With `--idle-timeout`, Fabric stops the guest on its own once no command runs and no terminal is attached. A detached shell counts as idle.

To run these steps from buttons in a T3 Code thread, see [T3 Code actions](operators/t3-code.md).

If the owning machine's provider restarts or crashes, the session is lost. The next `fabric dev`, `fabric env exec`, `start` or `resume` withdraws the old workspace export and boots a fresh guest. Fabric replays no command, and the old shell and its processes are gone. Check the effects of an interrupted command before you run it again.

## Work in a checkout

In an ordinary directory or main checkout, `fabric dev` gives the selected guest **read-write access to the entire current directory**, including hidden files, credentials in the tree, Git metadata and ignored files. Changes show up in your editor immediately. Only share trusted projects with trusted providers.

In a linked Git worktree, Fabric [imports a private branch](#work-on-a-pr) once. Edits on each side stay separate. Run `fabric dev app --setup` to register either kind of workspace and print its path without booting a guest or installing packages. If the linked worktree is replaced or its branch or HEAD changes, use a new environment name. The earlier files remain at `fabric env path app`.

### Choose a development image

An explicit image wins. Otherwise Fabric reads the project files without executing them. A declared preparation command or a pinned Node package manager takes priority. With no preference, a single matching manifest and lockfile can select npm, pnpm, Yarn, Bun, Cargo, Go or Python. Python uses `pyproject.toml` with `requirements.txt`. If several toolchains match, Fabric keeps the stock guest. A custom image requires Docker on the submitting machine.

Use `fabric dev app --prepare` to run the configured or inferred dependency command before the shell or a one-off command. This can execute project code and write to your workspace. Each explicit request runs it again. If preparation is ambiguous, declare `prepare` in [the project settings](project-commands.md). Network access still requires a separate opt-in. A failed preparation stops the command.

For a single guest with an image or an explicit native backend, temporary directories and home use its private work disk. A guest file watcher can observe changes there. Stopping the guest discards those directories. Keep durable files under `/workspace`. For changes made on another machine to an exported tree, configure your watcher to poll.

Type `exit` to end the shell. To run one command without a shell, use `fabric dev app -- sh check.sh`. The first invocation saves the image and resource settings read from [`fabric.ts`](project-commands.md#choose-providers-for-a-repository). Pass `--placement project` to apply and save its placement. Reopening the environment reuses the saved settings. From another directory on the same machine, use `fabric env shell app`. To register a fleet environment without starting, use `fabric dev app --setup --fleet`.

- `fabric env list` shows live paths, private workspaces and the provider names for running sessions. Use `fabric explain JOB` to see which providers actually completed processes for a command. `fabric env path app` prints the owner's path.
- `fabric env stop app` releases the guest. The next command boots a fresh one with the same files. Open terminals, background processes, guest RAM and temporary files end at stop. Provider runtime limits still apply while the guest is busy.
- `fabric env remove app` after stop forgets a live directory and leaves every source file in place. Removal of a **private** workspace deletes that workspace, including unpublished edits.

There are **no automatic workspace snapshots**. A live environment uses the existing directory. A private Git import stores one working tree and the selected history. Image caches, guest work disks, logs and files your tools install still use space. Check `fabric storage` and preview cleanup with `fabric clean --dry-run`.

Budget **8 GiB per active native VM** by default. Each provider allocates its work disk in full before boot and releases it at shutdown. One native shell and two concurrent native checks reserve 24 GiB in total. A two-member native Span and one native check also reserve 24 GiB across the providers. Size this per provider with `--work-disk-mib` on `fabric up`, `fabric join` or service installation. A smaller disk must still fit the guest's temporary files and all changes made by the check. Stop idle sessions or set `--idle-timeout` to release their disks.

## Run checks while a shell is open

From a second terminal on the submitting machine, run a command against the environment's files. The environment can be running or stopped.

```sh
fabric env check app -- sh check.sh
fabric env check app --requires arm,host=linux -- sh check.sh
id=$(fabric submit --check app --on beta -- sh check.sh)
fabric logs "$id" --follow
fabric wait "$id"
```

Each check gets a separate native VM. Its lower layer reads the live workspace through a read-only export. Changes, including deletes and new files, go to a disposable layer on that guest's work disk. A write can copy a whole changed file into that layer. Save any output you need to stdout or stderr, or use a [frozen check](#check-a-frozen-copy-and-keep-its-outputs) with `--output`. The source stays live, so hold off on edits during a reproducible run, or use `--base` and `--expect` as in [step 5](#a-day-in-one-repository) to detect them. Use a separate private branch for stable input. A check can still have external effects if you have enabled networking.

A check on a Span uses one provider from the configured set. With no provider list it can use the fleet. Use `--on beta` to give another enrolled provider read access to the **whole workspace**, including hidden and ignored files in a live directory, even if it is outside your Span. `--requires TERMS` picks any matching provider the same way, runs with isolated networking and cannot be combined with `--on`. A check needs capacity alongside the running shell. Pass `--deadline 2m` to bound admission. Use `fabric submit --env-name app -- sh build.sh` when you need the command's file writes to persist. Exit the interactive shell first. A detached shell still holds the command slot.

## Check a frozen copy and keep its outputs

A plain check reads the live workspace, so an edit during the run can reach it. Add `--frozen` to run the check on a private copy taken before the command starts. Name each file you want back with `--output`. This example uses a Git checkout and an image that includes Git.

```sh
fabric env check app --frozen --output dist/files.txt -- sh -c 'mkdir -p dist && git ls-files > dist/files.txt'
fabric explain last
```

Fabric copies the workspace into private staging under your Fabric home and prints `fabric: froze N files, B bytes, sha256 DIGEST` before the guest starts. In a Git workspace the copy keeps each root's branch, history, base and index, and takes tracked and unignored untracked files as they are on disk. Stage or reset any `git add -N` entries before importing a checkout. Ignored files such as `node_modules` stay behind, so the image or the command must supply dependencies. A directory without Git is copied whole. A file that changes during the copy, a special file or a file name that is not UTF-8 refuses the check. Edits to the checkout after the copy do not reach the guest.

The guest reads and writes the copy. Fabric deletes the declared outputs from the copy before it hashes the input, so an old build result cannot pass as a new one. After the command exits 0, Fabric prints `fabric: published N outputs to DIR`. `DIR` is `artifacts/JOB` in your Fabric home. It holds each output under `files/` and a `manifest.json` with the input digest and the SHA-256 of every input and output file. To recompute the input digest, hash the manifest entries in order with SHA-256, using compact JSON and a newline after each entry. If an output is missing, is a symbolic link or is not a regular file, Fabric publishes nothing and records the check as `incomplete`. Fabric removes the copy when the check ends. If it cannot confirm that the provider withdrew the copy, it keeps the copy and prints its path.

Each `--output` is a relative file path outside `.git`. Two outputs cannot differ only in case, and one output cannot lie inside another. `--output` needs `--frozen`. `--base` and `--expect` check the copy.

## Forward a guest port

`--forward PORT` or `--forward LOCAL:GUEST` on `fabric dev` or `fabric env create` saves a TCP forward with the environment. Repeat the option for more ports. Set forwards when you create the environment. Reopening it with different forwards is refused.

Use `fabric dev app --forward auto` to discover servers started in the interactive shell. Open the URL Fabric prints, including after you reattach. It checks about twice a second and forwards up to 32 unprivileged TCP ports (1024 and above) owned by the shell session and reachable over IPv4 loopback. If the same port is busy on the host, Fabric picks a free local port. Manual mappings take precedence. Closing a server removes its automatic mapping.

- The host end listens on `127.0.0.1:LOCAL` on the machine that owns the environment. Other machines cannot connect, and no provider opens a new external port.
- Each connection reaches `127.0.0.1:GUEST` inside the guest over IPv4. A server that listens only on `::1` does not answer.
- Forwards run while an interactive shell is alive, attached or detached. They close when the shell exits or the guest stops. `fabric env exec` and a piped shell forward nothing.
- If a manually requested host port is already in use, the shell does not start and the error names the port.
- One shell carries at most 64 connections at a time.

## Send CUDA work from the shell

Guests have no GPU. To let an interactive shell send CUDA work to a [host workspace](placement.md#cuda), grant one workspace and one pinned Docker image when you create the environment. On the GPU provider, read the image ID.

```sh
docker image inspect --format '{{.Id}}' train:local
```

On the machine that owns the checkout, create the environment with that ID. Replace `sha256:DIGEST` with the printed value.

```sh
fabric dev app --allow-dispatch --allow-cuda train --cuda-image sha256:DIGEST
```

Inside the shell, send the command.

```sh
fabric on cuda -- python3 train.py
```

The host runs `fabric on cuda --workspace train --image sha256:DIGEST -- python3 train.py` with its own enrollment. The command runs in a container of that image, in the `train` worktree on the provider that declared it. It does not see the environment's files. The provider must have approved your machine for that workspace, as for any `fabric on --workspace`. The guest sends only the command's arguments, so it cannot choose another workspace or image. `fabric on cuda` with any other term is refused. In an environment without a grant, `fabric on cuda` fails with `this shell has no CUDA grant`.

`--allow-cuda` takes a workspace name and needs `--allow-dispatch`. `--cuda-image` takes `sha256:DIGEST` or `NAME@sha256:DIGEST`. A tag such as `train:local` is refused.

## Use several machines

```sh
fabric dev pair --span --provider alpha --provider beta
```

Inside the guest, run your project commands as usual. Span places eligible child processes. For a command that must run on one member, use an external executable with its full path.

```sh
FABRIC_SPAN_TARGET=beta /bin/sh ./build.sh </dev/null
```

The name must identify one current member. A missing, ambiguous or incompatible target fails the exec. Shell builtins and in-process applets bypass exec. Give the program a closed input stream and avoid inherited extra file descriptors. Only the origin routes execs. When the script moves to beta, its children run on beta too. Set the variable for one command to avoid pinning later commands in the origin shell. [Placement details](../native/span/README.md#pinning-a-process-to-a-member)

Omit the provider list to select compatible available members at startup. Span needs at least two. Each has its own kernel, RAM, loopback and device access. Keep SQLite clients, local sockets and processes that share memory on one member. Use `--fleet` for a single automatically placed guest, `--on alpha` to pin the whole session, or `--requires arm,host=linux` with `--fleet` or `--span` to accept only matching providers. The running session stays put until stopped. Run an independent project with its own placement from the submitting machine. No guest needs enrollment keys. Guests have no physical GPUs and Span creates no distributed training group. Run CUDA work in a [host workspace](placement.md#cuda), or send it there from a shell with a [CUDA grant](#send-cuda-work-from-the-shell).

## Work on a PR

For a linked Git worktree, import it once. Pick a Linux image containing Git, a shell and the project tools. Replace the image and comparison branch below as appropriate.

```sh
fabric env create pr-a --git . --base origin/main --fleet --image node:24-bookworm
fabric env exec pr-a -- git status --short
fabric env shell pr-a
```

The import preserves the checked-out branch or detached HEAD, unpublished commits, upstream, named base, staged content, local edits and unignored untracked files. It omits ignored files, other refs, stashes, host Git configuration, remotes and hooks. **Review what you import.** Tracked files and history can contain secrets. Untracked .env files, .npmrc and node_modules are refused. Keep the source still during import. Resolve conflicts and finish merges or rebases first. Submodules, nested repositories and sparse checkouts are unsupported. Repository-local filters such as Git LFS may need setup in the image.

Use one name per PR. Repeat `--git ../sibling` to keep several independent repositories side by side under their directory names. The same `--base` must exist in every repository. A single source occupies `/workspace`. Install dependencies inside the new workspace, granting `--network direct` at creation only if needed.

`exec` and `check` verify Git in the guest before starting your command. When a base is set they also verify its merge base with HEAD. Fabric sets Git’s `safe.directory` for the declared workspace roots in guest processes so differing user IDs work. Host Git configuration stays unchanged. A dirty tree remains dirty. Commands that compare commits see committed changes only. Check test counts and selected packages before treating a zero exit as evidence.

After committing in a trusted private workspace, bring that commit back to a new local branch for review. This leaves the current host checkout in place.

```sh
fabric env stop pr-a
git fetch --no-tags "$(fabric env path pr-a)" HEAD:refs/heads/review-pr-a
git log -1 review-pr-a
```

For several repositories, append the relevant repository directory to the path and run the fetch in its corresponding host repository. Uncommitted files stay in the private workspace. To start a dependent PR at a local commit without publishing, create a separate Git worktree from the review branch and import that worktree. Remove the environment only after recovering everything you need.

## Run a first command

Run `fabric status` to check that the submitting machine has a running provider. Try the stock guest with an empty workspace.

```sh
fabric env create dev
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

`--from` copies the directory, including hidden files. Check the contents before sharing them with the provider. Keep the source unchanged until creation finishes. As with a live directory or a single Git repository, Fabric reads the image and resource defaults from `fabric.ts`. Pass `--placement project` to save the declared provider choice. With multiple Git repositories, choose providers explicitly. Edits in the guest stay in the copy. Omit all source flags for an empty workspace. Omit all placement flags for the enrolled provider on the submitting machine.

`--allow-dispatch` lets an interactive shell in the environment run `fabric on TERMS -- COMMAND` as a private check. Set it with `fabric dev` or `fabric env create` when you create the environment. The guest gets no credentials and no host command, and the check needs a provider with a native VM. [Step 4](#a-day-in-one-repository) shows the flow. Add `--allow-cuda` and `--cuda-image` to [send CUDA work](#send-cuda-work-from-the-shell) to one host workspace.

To take the image, size, backend and requirements from a published task, use `--from-task NAME --pin PUBLISHER@DIGEST`. [Remote tasks](remote-tasks.md#open-an-environment-from-a-task) shows the flow.

Choose `--backend wasm` or `--backend native-vm` to require a backend. A custom image needs the native backend, a supported ARM64 provider and Docker on the submitting machine. An interactive shell also needs `/bin/sh` in the image. Use `--cpus` and `--memory-mib` to request a guest size at creation. Wasm guests take at most 2048 MiB.

`fabric env create dev --idle-timeout 10m` stops a running guest after 10 minutes without an exec or shell. The timer starts when the guest is ready and after the last command settles. Active or queued commands and an attached terminal keep it alive. Detaching starts the idle timer. Status checks do not reset it. A timeout uses the same graceful stop and export release as `fabric env stop`, and the saved workspace remains available for `fabric env resume`. Omit `--idle-timeout` to keep the guest running until explicitly stopped.

Guests default to `--network isolated`. `fabric env create dev --network direct` requests [outbound access](project-commands.md#choose-a-toolchain-and-network) through the selected provider. Native guests keep resolver settings in their private overlays.

Direct networking needs the selected provider's approval. Start that provider with `--allow-guest-network`, or start the local provider with it when `--on` is omitted. `start`, `exec` and `shell` check approval when the guest starts. If approval is missing, they refuse before publishing the workspace export or booting a guest. A provider also refuses a direct job before reservation, work disk allocation or boot. Creating an environment with direct networking does not start a guest, and missing approval does not fail `create`. Snapshots and forks keep the network setting, and environment jobs record it.

## Run many jobs in standing guests

Create an environment with `--jobs` to keep guests running for `fabric run`. Later runs with the same root start inside them instead of booting a guest and reserving its cores and memory.

```sh
fabric env create live --jobs --root dev.tar --span --provider small --provider gx10-a --provider gx10-b \
  --cpus 20 --memory-mib 65536 --network direct --share ~/projects/app/.git
fabric run --preset fleet --project . --root dev.tar -- pnpm test
```

The run needs no new flag, and nobody has to start the guests. A run that finds them down boots its own guest as usual and starts them for the next one. `fabric env stop live` keeps them down until `fabric env start live`.

Each job gets a fresh copy of the project, its own processes and a private writable copy of the root on the disk of the machine Span picks. Everything it wrote is removed when it ends, except files named with `--output`. The first provider only relays output and gets a small guest. The others get the size you name, reserved once for the life of the environment.

- `--memory-mib` on a run limits that job, 2048 MiB when omitted. It reserves nothing. A job that passes the limit is killed and exits 137. `--cpus` gives it that many of the guest's cores, one when omitted, and `nproc` shows them. Other jobs can use the same cores.
- `--share DIR` lets jobs read a host directory. A project's Git directory must be inside one, or the run boots its own guest.
- A run also boots its own guest when it uses another root, `--image`, `--stdin`, `--mount`, `--live` or `--user`, asks for more cores or memory than a member has, or names a provider or requirement the Span does not meet.
- A job is root in its own files and processes only. It has its own range of user IDs, its own loopback and its own memory limit, but it shares the kernel and the disk's free space with the others. A guest of its own is the stronger separation.
- A command killed by a signal exits 128 plus the signal. In a guest of its own the run exits 1.
- The guests take no more jobs after seven hours, when a machine is lost or when Fabric is updated. They end with the last running job, or an hour later. A lost machine ends its own jobs as `lost`. If all the guests are lost, their jobs end as `unknown`. Fabric repeats neither. `last-error` in the environment's directory says why it ended.

## Input, output and files

- `exec` forwards arguments after `--` and returns the guest command's exit status. Use `--stdin` to stream input. Otherwise the command sees EOF.
- `shell` connects a controlling pseudo-terminal when both input and output are terminals. Window resizes and control keys reach the guest. `Ctrl-]` detaches and leaves the shell running, and the next `shell` or `fabric dev` reattaches to it. Piped input runs a non-interactive shell that ends with its input. For trusted host commands, use the separate `fabric shell` workflow.
- Both commands print a job ID on stderr. Use `fabric logs JOB` for recorded output, `fabric inspect JOB` for exit and resource details, and `fabric cancel JOB` to interrupt a one-shot command. For a persistent shell, use `fabric env stop NAME` instead. Terminal output can include echoed input. To separate the job ID from guest stderr, use `fabric env exec build --report-fd 3 -- npm test 3>report.txt`.
- While stopped, `read` and `write` transfer raw bytes. Use a relative file path under `/workspace` with an existing parent directory. Paths through symlinks are refused. A write replaces one directory entry after input finishes. Other hard links keep the previous contents.

## Snapshots and forks

```sh
fabric env snapshot build green
fabric env fork green experiment
fabric env exec experiment -- npm test
fabric env list --json
```

Snapshots are explicit and available for private workspaces only. Stop the environment before taking a snapshot. It captures the workspace and guest configuration, including the image, backend, size, network and idle timeout. A fork leaves out the CUDA grant and port forwards. Each fork gets its own writable copy. Copies retain symlinks, hard links and file modes and use filesystem clones when available. The image reference is saved as supplied. Pin it by digest to keep the same toolchain across starts and forks.

```sh
fabric env stop experiment
fabric env remove experiment
fabric env remove-snapshot green
```

Removal permanently deletes the named workspace or snapshot. The source project and other forks keep their own files. `list --json` includes both environments and snapshots.

## Recover an interrupted environment

If a provider disappears or a command loses its connection before confirming exit, `fabric inspect JOB` reports `unknown`. The command may already have written files. Fabric does not replay it. Run `fabric env list`.

1. If the environment is `interrupted`, check `fabric status` and restore the submitting machine's provider with the same `FABRIC_HOME`.
2. Check the result before you start a guest. Run `fabric env stop NAME` to withdraw the old workspace and scratch exports, then use `fabric env read NAME PATH` while the state is `stopped`. If withdrawal cannot be confirmed, Fabric keeps the workspace locked. Retry after restoring the provider. Scratch from older sessions without an ownership record is left in place.
3. Run `fabric dev`, `fabric env exec`, `start` or `resume`. Each one withdraws an interrupted session's export first, then boots a fresh guest. Confirm the effects of the earlier command before running it again.
