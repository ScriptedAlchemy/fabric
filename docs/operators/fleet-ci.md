# Run CI on the Fabric fleet

The [fleet job](../../.github/workflows/unkernel.yml) uses a dedicated enrollment with one submitter and two Linux ARM64 providers. The submitter runs the GitHub Actions runner. Each workflow step invokes `fabric on` to run a host command in an approved [provider workspace](workspace-shell.md).

1. **Gate.** Fabric chooses between `fleet-a` and `fleet-b` based on available capacity. The provider fetches the exact commit, installs locked dependencies and Chromium, restores or builds the Wasm kernels and runs `npm run gate`. The gate builds native images and checks skips against host capabilities, including KVM, ARM64 and shared memory. The RDMA device tests can skip when their prerequisites are missing. Apple Virtualization still requires a Mac.
2. **Span.** The provider with `fleet-a` reuses the build for that commit or builds locally. It copies the build to the second host. [The two-host probe](../../scripts/span-two-host.mjs) checks machine identities, builds and process receipts. Each step creates a temporary Fabric home under the workspace and removes it on exit.

## Who can run host commands

Only pushes and manual runs on `main` and pull requests from branches in this repository qualify. Require approval for outside contributors in Actions settings. The job condition excludes forks even after approval. A separately installed [runner hook](../../scripts/fleet-runner-hook.mjs) checks the workflow and event again before the first step.

Anyone who can push a branch can run code as the CI user on these hosts. Use dedicated accounts and workspaces. Keep the runner hook outside job directories and update its installed copy only after reviewing changes on `main`.

## Set up the enrollment

Use a private `FABRIC_HOME` for CI on each machine. Install Fabric on all three hosts. Install Git, Node, Go, the native build tools, Docker, Playwright system dependencies and rsync on both providers. Configure noninteractive SSH from the first provider to the second.

1. Start the submitter with `fabric up --fabric-name fleet-ci --name seed --listen SEED_IP:42271 --no-announce --max-jobs 1 --max-runtime 4h`. Replace the address with the host's LAN address. Issue a separate `fabric invite --out FILE` for each provider and transfer it privately.
2. Create an empty, owner-only workspace directory on each provider. Inside that directory, the build uses `umask 022` so an unprivileged guest can execute the test tools. Start each with `fabric join --name NAME --invite-file FILE --listen HOST_IP:42271 --no-announce --max-jobs 2 --max-runtime 4h --workspace fleet-a=/absolute/path/to/workspace`. Use distinct names and addresses and use `fleet-b` on the second provider. After enrollment, omit the invite on subsequent starts. On each provider run `fabric approve SEED_ID --workspace-commands` using the submitter ID from `fabric ls`.
3. Write the settings below in `fleet-ci.env` in the workspace, beside the disposable `checkout/` directory. The [step script](../../scripts/fleet-ci.sh) reads this shell file because workspace processes inherit a limited environment.
4. On the submitter, [register a repository runner](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/adding-self-hosted-runners) with the `fabric-fleet` label. Set `ACTIONS_RUNNER_HOOK_JOB_STARTED` in its `.env` to an executable script that runs the installed hook with Node and propagates its exit status. Set `FABRIC_HOME` to the seed's private home. Put `fabric` on the runner service's `PATH` and start the runner.

| Variable | Workspace | Value |
| --- | --- | --- |
| `FABRIC_CI_PATH` | Both | Optional directories to prepend to PATH for Node and Go |
| `FABRIC_CI_GUARD` | Both | Optional absolute path to the host lock command supporting `run -- COMMAND` |
| `FABRIC_CI_PEER` | fleet-a | SSH destination for the second host |
| `FABRIC_CI_LISTEN`, `FABRIC_CI_PEER_LISTEN` | fleet-a | Local and peer addresses on the private link |
| `FABRIC_CI_PEER_DIR` | fleet-a | Dedicated disposable build directory on the second host. The copy deletes extraneous files here. |
| `FABRIC_CI_PEER_NODE`, `FABRIC_CI_PEER_GUARD` | fleet-a | Optional remote Node and host lock commands |

When sharing the hosts with timed measurements, use the same guard for both workloads and acquire the first host before the second. Each checkout also has its own lock. Stopping the submitter runner leaves fleet jobs queued while hosted jobs continue.
