# Workspace shell

One shell can run simultaneous commands in worktrees owned by different kernels. Run the providers in the same prepared Linux image with the toolchains and dependencies the jobs need. Give each mutable worktree one provider. The shell discovers its owner when it opens and uses that provider whenever it runs a command in the worktree.

[Mac and Spark trial](../cluster/results/workspace-shell-mac-spark.json)

On each member, prepare an unprivileged execution environment and a private bearer token file. Configure the physical mount points in a provider JSON file. The example listens on loopback. For LAN access set `bind` to the provider address, add `tls` with `key` and `cert` file paths, and trust the certificate on the client.

```json
{
  "name": "spark-a",
  "workspaces": { "rspack": "/workspace/rspack" },
  "tokenFile": "spark-a.token",
  "port": 47438,
  "cpus": 20,
  "concurrency": 4
}
```

```sh
npm run fabric:workspace -- serve provider.json
```

Use a shell JSON file with the provider URLs and local paths to their corresponding bearer token files. `manifest` is optional and accepts a disk path or HTTP URL for the Node Module Federation manifest. When set, the shell imports `openWorkspace` from the remote's `workspace` exposure.

```json
{
  "providers": [
    { "url": "https://spark-a:47438", "tokenFile": "spark-a.token" },
    { "url": "https://spark-b:47438", "tokenFile": "spark-b.token" }
  ],
  "jobCpus": 5
}
```

```sh
npm run fabric:workspace -- shell shell.json
```

```sh
workspaces
cd /workspace/rspack
cargo build &
cd /workspace/t3
pnpm test &
jobs
wait
```

Each command line runs under `/bin/sh` on the selected member. A foreground command streams output and Ctrl-C requests cancellation. Use `kill %1` to cancel a background job and `wait %1` to get its exit status. The launcher accepts a whole command line, including pipelines and redirection. Its session keeps the current directory and job state. The provider API also accepts finite stdin data. Commands that require a terminal or persistent shell variables across lines need a terminal session on a member.

A background service listens on its member's network interfaces. Provision a reachable address or a port forward for clients. `exit` stops the shell's background jobs, including services.

The workspaces form one namespace for the coordinator. A program runs against the filesystem of its member, using the tools and mounts there. Place common read-only files at the same path in the base image. Configure shared storage separately if programs on different members need to access the same mutable file. By default the shell divides the member's available cores across its available job slots. A free 20-core member with four slots offers five cores per command. Set `jobCpus` to request a specific reservation. Use the member's normal container or OS resource controls for hard CPU and memory limits.
