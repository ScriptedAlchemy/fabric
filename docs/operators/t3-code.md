# Run Fabric from T3 Code actions

[T3 Code](https://t3.codes) reads project actions from a `t3.json` file at the repository root. Five actions are enough to work in a [named environment](../environments.md) from a T3 thread. One provisions the environment when T3 creates a worktree, one opens or rejoins a Linux shell on it, one runs a check beside that shell, one shows status and one stops the guest. The setup action is the only one that runs on its own, and only after you import it. The others run when you click them. None runs when a thread settles, and none grants a provider anything your own `fabric` commands would not.

## Import the actions

T3 never imports `t3.json` actions for you. In T3 Code's settings, open **Projects** and then **Actions**, choose **Import scripts** and pick the actions listed under **Import from t3.json**. Run them from the thread details panel or the command palette, or bind one to a key with `script.ID.run` in T3's keybindings. Each action runs in a T3 terminal at the thread's checkout. For a worktree thread, that is the worktree.

This repository's [`t3.json`](../../t3.json) defines these actions.

| Action | Runs | What happens |
| --- | --- | --- |
| Fabric setup | `fabric dev NAME --setup --forward auto --idle-timeout 30m` | Runs when T3 creates a worktree for a new thread. Saves the environment, prints the path of the workspace the guest will use and exits. It boots no guest and contacts no provider. |
| Fabric shell | `fabric dev NAME --forward auto --idle-timeout 30m` | Opens a shell in a guest with the workspace at `/workspace`, read-write. Running it again reattaches to the same shell. |
| Fabric check | `fabric env check NAME -- node --test packages/contract/test/peer.test.ts` | Boots a separate native guest that reads the workspace and throws its writes away, then runs the contract codec test |
| Fabric status | `fabric env list` and `fabric status` | Prints this checkout's environment name, every environment and the enrolled providers |
| Fabric stop | `fabric env stop NAME` | Ends the shell, its processes and the guest. The files stay where they are. |

`NAME` is `t3-`, the checkout's folder name in lowercase letters, digits and hyphens, then a checksum of its full path. Every action computes the same name, so each T3 worktree gets its own environment and two checkouts with the same folder name never share one. The Fabric status action prints it, so you can use it in a host terminal. No action names an image. Fabric picks one for the workspace, and the setup action saves that choice with the other options.

The check needs no installed packages. The codec test imports only Node built-ins and the repository's own sources, so it passes in a fresh clone under Node 24. `fabric env check` needs an existing environment, running or stopped. In a worktree thread the setup action has made it. In a main checkout, run the Fabric setup or Fabric shell action once first.

## Provision each worktree

T3 runs the first imported action marked `runOnWorktreeCreate` in the new worktree, with `T3CODE_PROJECT_ROOT` and `T3CODE_WORKTREE_PATH` set. Fabric setup sets `async` to `false`, so the thread's agent starts only after setup has exited. Setup takes about as long as reading the worktree, because it starts nothing remote.

T3 can skip setup. It does not run an action you have not imported. It skips setup for a worktree the agent creates unless the thread has **Full access**. Run the Fabric setup action by hand in such a worktree before you use the shell or check.

Where the guest works depends on the checkout.

- **A T3 worktree** is a linked Git worktree. The first setup imports it once into a [private Git workspace](../environments.md#work-on-a-pr) under your Fabric home and prints that directory. Later setups reuse the import while the same worktree, branch and HEAD remain in place. If T3 moves the worktree to a new head, Fabric refuses to reuse the old import. Save your work and choose a fresh name or a new worktree.
- **A main checkout** stays live. The guest uses the checkout itself and setup prints the checkout's own path.

`fabric env path NAME` prints the same directory at any time.

**Fabric shell** enables [automatic loopback forwarding](../environments.md#forward-a-guest-port). Use the printed address if two worktrees start servers on the same port.

### Keep edits in one tree

In a T3 worktree, the guest and the T3 worktree are two separate trees. The guest edits the private workspace. The thread's agent and your editor edit the worktree. Neither sees the other's changes, and the Fabric check action tests the private workspace.

Pick one tree per thread and make every change there.

- To work in the guest, edit and commit in the Fabric shell or in the directory that setup printed. Bring the commits back to the worktree with `git fetch --no-tags "$(fabric env path NAME)" HEAD:refs/heads/review-NAME`, as [Work on a PR](../environments.md#work-on-a-pr) shows.
- To work in the worktree, do not use the guest for that thread. A later setup does not import the worktree again, so a guest started after you edit the worktree still has the files from the first import.

Uncommitted files in the private workspace stay there. Recover them before `fabric env remove NAME`, which deletes the private workspace.

## Detach and come back

Press `Ctrl-]` in the shell, or close the T3 terminal, to detach. The shell and its background processes keep running. Run the Fabric shell action again to reattach, and Fabric prints the most recent output from while you were away. `--idle-timeout 30m` stops the guest 30 minutes after the last command ends with no terminal attached, so a forgotten thread releases its CPUs, memory and work disk. The next Fabric shell action boots a fresh guest on the same files. [Details](../environments.md#a-day-in-one-repository)

The first Fabric setup or Fabric shell action saves the forwards and timeout with the environment. The setup and shell actions pass the same options, because Fabric refuses to reopen an environment with different forwards. To change them, run the Fabric stop action, then `fabric env remove NAME` in a host terminal, then edit both actions in `t3.json`. Removing a live environment leaves the checkout's files in place. Removing an imported one deletes its private workspace.

## Choose the Fabric command

Each action runs `$FABRIC` when that variable is set. Otherwise it runs `node_modules/.bin/fabric` from `T3CODE_PROJECT_ROOT`, the main checkout T3 passes to every action, or from the current directory outside T3. A T3 worktree thread therefore uses the main checkout's build, while the guest works in the workspace setup printed.

In this repository, build that command once in the main checkout. [Build from source](../reference.md#build-from-source) lists the steps. `npm run build:cli` is enough to rebuild the command after a source change, and the check needs the native image that `npm run build` makes. To use an installed release instead, start T3 Code with `FABRIC=fabric` in its environment.

The actions need a running provider on this machine. Start one as [Providers](providers.md) describes. An image other than the stock guest needs Docker on this machine and an ARM64 provider with a native VM, as in [Choose a workspace and provider](../environments.md#choose-a-workspace-and-provider).

## Add the actions to another project

Copy this file to the root of your repository as `t3.json`. It is a Vite project's version, with Fabric installed on the `PATH`. Change the check command to suit the project. Keep the first part of each command as it is, so every action finds the same environment.

```json
{
  "$schema": "https://t3.codes/schema/t3.json",
  "scripts": [
    {
      "name": "Fabric setup",
      "command": "sh -c 'f=${FABRIC:-fabric}; d=$(pwd -P); set -- $(printf %s \"$d\" | cksum); n=t3-$(printf %s \"${d##*/}\" | tr A-Z a-z | tr -cs a-z0-9 - | cut -c1-30)-$1; exec \"$f\" dev \"$n\" --setup --forward 5173 --idle-timeout 30m'",
      "icon": "configure",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Fabric shell",
      "command": "sh -c 'f=${FABRIC:-fabric}; d=$(pwd -P); set -- $(printf %s \"$d\" | cksum); n=t3-$(printf %s \"${d##*/}\" | tr A-Z a-z | tr -cs a-z0-9 - | cut -c1-30)-$1; exec \"$f\" dev \"$n\" --forward 5173 --idle-timeout 30m'",
      "icon": "play"
    },
    {
      "name": "Fabric check",
      "command": "sh -c 'f=${FABRIC:-fabric}; d=$(pwd -P); set -- $(printf %s \"$d\" | cksum); n=t3-$(printf %s \"${d##*/}\" | tr A-Z a-z | tr -cs a-z0-9 - | cut -c1-30)-$1; exec \"$f\" env check \"$n\" -- npm test'",
      "icon": "test"
    },
    {
      "name": "Fabric status",
      "command": "sh -c 'f=${FABRIC:-fabric}; d=$(pwd -P); set -- $(printf %s \"$d\" | cksum); n=t3-$(printf %s \"${d##*/}\" | tr A-Z a-z | tr -cs a-z0-9 - | cut -c1-30)-$1; echo \"fabric environment $n\"; \"$f\" env list && \"$f\" status'",
      "icon": "debug"
    },
    {
      "name": "Fabric stop",
      "command": "sh -c 'f=${FABRIC:-fabric}; d=$(pwd -P); set -- $(printf %s \"$d\" | cksum); n=t3-$(printf %s \"${d##*/}\" | tr A-Z a-z | tr -cs a-z0-9 - | cut -c1-30)-$1; exec \"$f\" env stop \"$n\"'",
      "icon": "configure"
    }
  ]
}
```

Each command runs under `sh`, so it works the same when your T3 terminal runs zsh, bash or fish. It needs only `cksum`, `tr` and `cut`, which macOS and Linux both have. With the release tarballs installed in the project instead, replace `${FABRIC:-fabric}` with `${FABRIC:-${T3CODE_PROJECT_ROOT:-.}/node_modules/.bin/fabric}`.

### Preview the Vite server

`--forward 5173` makes port 5173 on the guest's loopback readable at `http://127.0.0.1:5173` on your machine. Fabric listens on your machine's loopback only, so no other host and no provider gains a port. The forward lasts while the shell runs, attached or detached, and the Fabric stop action releases it. In the shell, start Vite on the guest's loopback.

```sh
npm ci
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort &
```

Open `http://127.0.0.1:5173` in T3's browser panel. The guest has no outbound network by default, so `npm ci` needs a cache in the image or an environment created with `--network direct` on a provider that allows it. [Networking](../environments.md#choose-a-workspace-and-provider)

## Actions and the Fabric agent server

The actions are for you. They run `fabric` in a terminal you watch, with your Fabric home. `fabric agent` is a different thing, an MCP server that gives the coding agent tools to run commands in a guest. Add it under **Tools** in T3 Code's settings, not in `t3.json`, for example with `"command": "fabric"` and `"args": ["agent", "--environment", "NAME"]` to scope the agent to the environment the actions use. Its `fabric_check` tool runs beside your shell, as the Fabric check action does. Its `fabric_run` tool runs commands in the environment itself, which an open shell holds, so run the Fabric stop action before you give the agent that environment. [Coding agents](../sdk.md#coding-agents)

## What the actions do not do

- They grant no provider new access. `--allow-dispatch`, `--network direct` and CUDA placement each need you to add the flag yourself.
- The setup action boots nothing, contacts no provider and saves no network access, dispatch grant or CUDA grant with the environment.
- They share the whole workspace read-write with the guest, including hidden files and Git metadata, as `fabric dev` always does. In a main checkout that is the checkout. In a T3 worktree it is the private copy, which holds the worktree's tracked files, unignored untracked files and selected history. Use them only with providers you trust with those files. [Work in a checkout](../environments.md#work-in-a-checkout)
- They keep no state of their own. Fabric keeps the environment in your Fabric home, and `fabric env list` shows it.
