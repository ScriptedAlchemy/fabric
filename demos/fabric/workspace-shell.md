# Workspace shell

One shell can run simultaneous commands in worktrees owned by different providers. Run the providers in the same prepared Linux image with the toolchains and dependencies the jobs need. Give each mutable worktree one provider. The shell discovers its owner when it opens and uses that provider whenever it runs a command in the worktree.

[Mac and Spark trial](../cluster/results/workspace-shell-mac-spark.json)

For a local check, create a private token file and point the provider at an existing directory. Save this as `provider.json`, replacing the worktree path with an absolute path on this machine.

```sh
(umask 077; openssl rand -hex 32 > workspace.token)
```

```json
{
  "name": "local",
  "workspaces": { "project": "/absolute/path/to/a/worktree" },
  "tokenFile": "workspace.token",
  "port": 47438
}
```

```sh
npm run fabric:workspace -- serve provider.json
```

Save the shell configuration as `shell.json` next to the token. Start the shell in another terminal.

```json
{
  "providers": [
    { "url": "http://127.0.0.1:47438", "tokenFile": "workspace.token" }
  ]
}
```

```sh
npm run fabric:workspace -- shell shell.json
```

```sh
workspaces
cd /workspace/project
pwd
ls
```

For more hosts, add a provider entry and its token file for each host. On the provider set `bind` to its LAN address and set `tls.key` and `tls.cert` to certificate file paths. Use an HTTPS URL and trust that certificate on the shell host. The optional `manifest` field in `shell.json` loads the `./workspace` expose from a Node manifest on disk or over HTTP.

Each command line runs under `/bin/sh` on the selected provider. A foreground command streams output and Ctrl-C requests cancellation. Use `kill %1` to cancel a background job and `wait %1` to get its exit status. The launcher accepts a whole command line, including pipelines and redirection. Its session keeps the current directory and job state. The provider API also accepts finite stdin data. Commands that require a terminal or persistent shell variables across lines need a terminal session on a provider host.

A background service listens on its provider host's network interfaces. Provision a reachable address or a port forward for clients. `exit` stops the shell's background jobs, including services.

The workspaces form one namespace for the coordinator. A program runs against the filesystem of its provider host, using the tools and mounts there. By default the shell divides the provider's available cores across its available job slots. A free 20-core host with four slots offers five cores per command. Set `jobCpus` to request a specific reservation. Use the provider's normal container or OS resource controls for hard CPU and memory limits.

## Stream a workspace process with `runJob()`

Set `providerId` in `provider.json` to the provider's assigned ID in the form `SHA256:` followed by 64 lowercase hex digits. Pass that same ID and the bearer token to `connect(url, { token, providerId })`. Submit one process job using `client.runJob(job, { signal, onEvent })`. The job uses `isolation: "process"` and `where: { kind: "workspace", cwd: "/workspace/project" }`.

The stream carries an `accepted` event, binary output events, and a final process receipt for `done` or `killed`. The receipt must match the submitted job ID, provider ID, and workspace path. If the provider stops the process at its deadline, even a SIGTERM handler that exits zero produces `killed`. When a client reads slowly, the provider waits for the HTTP response to drain before reading more process output.

A disconnect before verified acceptance returns `unknown`. A disconnect after verified acceptance returns `lost`. Invalid frames or mismatched receipts reject with `ProviderProtocolError`. Each call submits once. Aborting a confirmed run requests cancellation and waits for the terminal response while the connection remains usable. The workspace shell continues to use `run()`.

For a browser client served from another origin, add that application's exact origin to `allowOrigins` in the workspace provider config. By default the provider allows no cross-origin browser calls. The provider still requires the bearer token.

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
npm run fabric:workspace -- serve-files storage.json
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
