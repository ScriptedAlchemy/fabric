# Run Fabric from T3 Code actions

[T3 Code](https://t3.codes) reads project actions from a `t3.json` file at the repository root. Four actions are enough to work in a [named environment](../environments.md) from a T3 thread. One opens or rejoins a Linux shell on the checkout, one runs a check beside that shell, one shows status and one stops the guest. Each action runs only when you click it. None runs when T3 creates a worktree or a thread settles, and none grants a provider anything your own `fabric` commands would not.

## Import the actions

In T3 Code's settings, open **Projects** and then **Actions**, choose **Import scripts** and pick the actions listed under **Import from t3.json**. Run them from the thread details panel or the command palette, or bind one to a key with `script.ID.run` in T3's keybindings. Each action runs in a T3 terminal at the thread's checkout. For a worktree thread, that is the worktree.

This repository's [`t3.json`](../../t3.json) defines these actions.

| Action | Runs | What happens |
| --- | --- | --- |
| Fabric shell | `fabric dev NAME --image node:24-bookworm --idle-timeout 30m` | Opens a shell in a guest with the checkout at `/workspace`, read-write. Running it again reattaches to the same shell. |
| Fabric check | `fabric env check NAME -- node --test packages/contract/test/peer.test.ts` | Boots a separate native guest that reads the checkout and throws its writes away, then runs the contract codec test |
| Fabric status | `fabric env list` and `fabric status` | Prints this checkout's environment name, every environment and the enrolled providers |
| Fabric stop | `fabric env stop NAME` | Ends the shell, its processes and the guest. The files stay in the checkout. |

`NAME` is `t3-`, the checkout's folder name in lowercase letters, digits and hyphens, then a checksum of its full path. Every action computes the same name, so each T3 worktree gets its own environment and two checkouts with the same folder name never share one. The Fabric status action prints it, so you can use it in a host terminal.

The check needs no installed packages. The codec test imports only Node built-ins and the repository's own sources, so it passes in a fresh clone under Node 24 in the `node:24-bookworm` guest. Run the shell action once before the check, because `fabric env check` needs an existing environment. The environment can be running or stopped.

## Detach and come back

Press `Ctrl-]` in the shell, or close the T3 terminal, to detach. The shell and its background processes keep running. Run the Fabric shell action again to reattach, and Fabric prints the most recent output from while you were away. `--idle-timeout 30m` stops the guest 30 minutes after the last command ends with no terminal attached, so a forgotten thread releases its CPUs, memory and work disk. The next Fabric shell action boots a fresh guest on the same files. [Details](../environments.md#a-day-in-one-repository)

The first Fabric shell action saves the image and timeout with the environment. To change them, run the Fabric stop action, then `fabric env remove NAME` in a host terminal, then edit `t3.json`. Removing a live environment leaves the checkout's files in place.

## Choose the Fabric command

Each action runs `$FABRIC` when that variable is set. Otherwise it runs `node_modules/.bin/fabric` from `T3CODE_PROJECT_ROOT`, the main checkout T3 passes to every action, or from the current directory outside T3. A T3 worktree thread therefore uses the main checkout's build, while the guest mounts the worktree.

In this repository, build that command once in the main checkout. [Build from source](../reference.md#build-from-source) lists the steps. `npm run build:cli` is enough to rebuild the command after a source change, and the check needs the native image that `npm run build` makes. To use an installed release instead, start T3 Code with `FABRIC=fabric` in its environment.

The actions need a running provider on this machine. Start one as [Providers](providers.md) describes. The custom image needs Docker on this machine and an ARM64 provider with a native VM, as in [Choose a workspace and provider](../environments.md#choose-a-workspace-and-provider).

## Add the actions to another project

Copy this file to the root of your repository as `t3.json`. It is a Vite project's version, with Fabric installed on the `PATH`. Change the image and the check command to suit the project. Keep the first part of each command as it is, so every action finds the same environment.

```json
{
  "$schema": "https://t3.codes/schema/t3.json",
  "scripts": [
    {
      "name": "Fabric shell",
      "command": "sh -c 'f=${FABRIC:-fabric}; d=$(pwd -P); set -- $(printf %s \"$d\" | cksum); n=t3-$(printf %s \"${d##*/}\" | tr A-Z a-z | tr -cs a-z0-9 - | cut -c1-30)-$1; exec \"$f\" dev \"$n\" --image node:24-bookworm --forward 5173 --idle-timeout 30m'",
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
- They share the whole checkout read-write with the guest, including hidden files and Git metadata, as `fabric dev` always does. Use them only with providers you trust with that checkout. [Work in a checkout](../environments.md#work-in-a-checkout)
- They keep no state of their own. Fabric keeps the environment in your Fabric home, and `fabric env list` shows it.
