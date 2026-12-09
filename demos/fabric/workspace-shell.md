# Workspace shell

Each provider declares and owns its workspace directories. A command runs as that machine's OS user and requires its operator's approval. Start from the same built Fabric revision on both machines. From each checkout, put the installed CLI on your path.

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
```

On A, start the seed. Keep it running and issue an invite from a second terminal.

```sh
fabric up --fabric-name lab --name alpha --workspace "alpha=$PWD"
fabric invite --out beta.invite
```

Transfer `beta.invite` privately to B with file mode `0600`. On B, join with its own checkout as the workspace. Keep the join process running.

```sh
fabric join --name beta --invite-file beta.invite --workspace "beta=$PWD"
```

Run `fabric ls` and copy alpha's provider ID. On B, grant alpha workspace command access using that ID. Run the shell on A.

```sh
# On B
ALPHA_ID=$(fabric ls | awk '$1 == "alpha" && $2 == "ready" {print $3}')
fabric approve "$ALPHA_ID" --workspace-commands

# On A
fabric shell
```

Inside the shell, `workspaces` lists claims at `/workspace/NAME`. Use `cd` to select a working directory. Commands outside the workspace namespace and commands with multiple owners are refused. If a destination denies access, the diagnostic gives the exact approval command for that operator.

Each command line runs under `/bin/sh`. Foreground output streams as it is produced. Ctrl-C requests cancellation. Use `&` to submit a background job, `jobs` to list jobs, `kill %1` to cancel one and `wait %1` to get its exit status. Jobs on different owners can overlap. The shell queues its jobs for each owner. `exit` stops its background jobs, including services. Command lines accept pipelines and redirection. A fresh process starts for each line, so shell variables and terminal state are per command. A service listens on the network interfaces of its owner.

For a routed network, add `--listen "$LOCAL_IP:47394" --no-announce` to both provider commands before issuing the invite. Set `LOCAL_IP` to the address of the link you want to measure on each machine. The invite carries the seed address.

To record one provider against both, use two writable Fabric checkouts prepared at the same revision with dependencies installed. From A, with the same running enrollment, run the benchmark.

```sh
fabric bench workspace --workspace alpha --workspace beta --rounds 3 --out "$PWD/demos/cluster/results"
```

The first workspace is the one-provider baseline. The benchmark uses 24 offline TypeScript builds per phase. The native process receipts carry no guest image. Cold means a fresh build directory, and warm means an incremental build after an edit to its generated entry. The [loopback smoke](../workspace/README.md) runs two workspace builds locally.

## Stream a workspace process with `runJob()`

The installed shell uses `discoveredWorkspace` from `@fabric/client/discovered-workspace`. It resolves the unique owner of `/workspace/NAME`, obtains a current workspace grant, pins the owner's TLS identity and presents the caller's TLS identity. Submit through its `run(cwd, command, args, { signal, onEvent })` method. The provider must have approved the caller as in the setup above.

An integration that holds an enrolled identity and a workspace grant can submit directly. `new PeerJobClient({ key })` from `@fabric/client/peer-jobs` opens peer sessions with that TLS identity, and `runWorkspace(target, grant, job, { signal, onEvent })` submits one process job. The job uses `isolation: "process"` and `where: { kind: "workspace", cwd: "/workspace/project" }`.

The provider answers the submission with admitted or refused, then sends an `accepted` event, output events carrying raw bytes as `data`, and a final process receipt for `done` or `killed`. The receipt must match the submitted job ID, provider ID, and workspace path. If the provider stops the process at its deadline, even a SIGTERM handler that exits zero produces `killed`. The provider sends one batch of records at a time and waits for the client to acknowledge it, so a slow client stops the provider reading more process output.

A session that closes before admission returns `unknown`, and one that closes after admission returns `lost`. A provider that sends nothing for 45 seconds, an answer to the submission or a heartbeat, loses the job the same way, and the client closes its session. Invalid records also end the job as `lost`. A receipt that does not match the submission rejects with `ProviderProtocolError`. A command whose executable cannot start ends `lost` with the reason, such as `ENOENT`. Each call submits once. Aborting an admitted run tells the provider to stop it and waits for the terminal outcome. Closing the session stops the job too. The installed workspace shell submits this way through enrolled providers.

Browser callers use `fabric open`, whose loopback API submits through the local enrolled identity. Its session URL carries the browser credential. [Browser demo](../browser/README.md)

## Share files with browser and Node guests

Start Fabric's filesystem provider on a Mac or Linux host. It creates a workspace directory on that host and exports it over HTTP(S). Native commands on the storage host can use the same directory directly. An Unkernel guest mounts it at a Linux path and uses its usual tools there.

Create a private token file with `umask 077; openssl rand -hex 32 > workspace.token`. Save this as `storage.json` beside it. The root is relative to that config file.

```json
{
  "root": "./workspace-data",
  "tokenFile": "workspace.token",
  "port": 47439,
  "allowOrigins": ["http://127.0.0.1:4173"]
}
```

```sh
npm run fabric:filesystem -- storage.json
```

Use the Node or browser manifest for your consumer. With the browser's module container, obtain the exposure using `container.get("./filesystem")`. With the Node runtime, use `federation.loadRemote("unkernel_remote/filesystem")`.

```js
const files = openFilesystem("http://127.0.0.1:47439", { token });
const vm = await machine.boot({ mounts: { "/workspace": files } });
try {
  const result = await vm.exec("sh", ["-c", "pwd; ls"], { cwd: "/workspace" });
  console.log(result.stdout);
} finally {
  await vm.stop();
  await files.close();
}
```

For machines on the LAN, configure `bind` and `tls` with a key and certificate trusted by your clients. Add each browser application's origin to `allowOrigins` and use the HTTPS provider URL. Supply the token at runtime. A token gives full write access to the exported tree, so choose a dedicated directory and share credentials only with trusted clients.

[Physical Mac to Spark file exchange](../cluster/results/workspace-filesystem-mac-spark.json)

The directory on the storage host is authoritative. Use separate worktrees for concurrent Git operations. The guest's 9P mount may cache metadata briefly, and POSIX file locks are local to each guest. Keep write-heavy build caches on the execution host. A native process on a different host needs a native filesystem bridge to mount the tree.
