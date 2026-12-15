# Run a project from one terminal

[Install Fabric](setup.md), open a project directory and try a command that uses only the stock Linux tools.

```sh
fabric run sh -ec 'pwd; ls -a'
fabric ps
```

The first command runs in a fresh Linux guest. It sees your **live, writable** directory at `/workspace`, including hidden files, Git metadata and any secrets in the project. Writes survive the guest. Use `--project DIR` to choose another directory or `--no-project` to keep files out. For a private working copy that you can resume later, [create an environment](environments.md). Only give trusted machines access to project files.

## Choose where to run

Try `fabric run --dry-run npm test` to preview the runtime, mount permissions, placement and network without starting a guest, recording a job or pulling an image. Add `--json` for a machine-readable plan. The plan makes no reservation. Admission, image availability and file access are checked at launch.

After [enrollment](setup.md), run `fabric status` for names, backends, CPU slots, memory and reasons a machine is unavailable. Each of the following examples submits one command.

| Command | Placement |
| --- | --- |
| `fabric run --local sh check.sh` | This machine, the default. Native VM if ready, otherwise Wasm for stock commands. |
| `fabric run --on beta sh check.sh` | One ready provider named beta. You can also give its full ID. |
| `fabric run --preset fleet sh check.sh` | A provider with compatible capacity, possibly this one. |
| `fabric run --distributed sh check.sh` | A [Span](span.md) across ready providers. Requires at least two. Eligible child processes can run on other members. |
| `fabric run --auto sh check.sh` | Decide from this project's recent job history and current offers. |

A distributed command starts once. A single process sees its own guest's CPUs. To give the scheduler parallel work, run independent commands concurrently in the script. Use `--cpus` and `--memory-mib` to set each guest's size. [Sizing and backend limits](reference.md#four-presets) apply. Use `fabric span --provider NAME` with explicit exports to limit the set of members.

With `--auto`, Fabric first needs a successful local result. On a later invocation it checks available slots, CPU, guest RAM budget, memory headroom and backends. It can try distribution across the compatible providers and share the project with them. An incompatible or busy member can sit out. It compares elapsed times including startup from up to five recent runs of each kind, using successful results. The key covers the project path, command, arguments, requested resources, guest options, image reference and network choice. It does not fingerprint your source tree or the contents behind a mutable tag. After a failed distributed attempt or one without remote work it stays local until you explicitly try distribution again. No command is repeated for calibration. Use `fabric explain JOB` to see the decision.

## Choose a toolchain and network

```sh
fabric run npm test -- --runInBand
fabric run --on beta --image my-project:deps python -m pytest
fabric run --no-project --network direct cat /proc/net/dev
```

Fabric options go before the executable. Everything after it goes to the program. The project forms of `node`, `npm`, `npx` and `corepack` infer `node:24-bookworm`. Python, Python 3 and pip infer `python:3.13-bookworm`. These [images](operators/images-and-roots.md) require Docker on the submitting machine and native VM support at the destination. Fabric can pull the image on the host. Prepare dependencies for Linux before running the command. Fabric does not install project dependencies. An explicit image or root wins. Other commands use the stock guest unless you supply a toolchain.

Guests default to `--network isolated`. For outgoing connections from a stock local Wasm guest use `--network direct`. That guest can reach services on networks accessible to your computer. Host loopback forwarding is disabled. Direct networking cannot be combined with a Docker image, prepared root, fleet or automatic placement. Provider communication and image pulls use the host network independently.

## Follow a job

A project run prints its job ID on the report stream, normally stderr. Use the full ID or any unique prefix from `fabric ps` in another terminal with the same Fabric home.

| Command | What you get |
| --- | --- |
| `fabric top` | Current provider reservations and active jobs. `--watch` refreshes the display. `--json` gives one snapshot of the active jobs. |
| `fabric ps` | Active and recent jobs, status, elapsed time and placement. |
| `fabric explain JOB` | Placement reason, elapsed time, failure and exit code when available. |
| `fabric inspect JOB` | JSON including resource requests and any receipt, timings or process statistics. |
| `fabric logs JOB` | Use `--follow` or `-f` to stream new bytes until the job ends or its log fills. The log retains combined stdout and stderr, up to the first 1 MiB. Live output to the original terminal continues past that limit. |
| `fabric cancel JOB` | Ask that job's submitting process to stop it. Check the final state with `inspect`. |
| `fabric dashboard` | A private [loopback dashboard](federated-control.md). Open the printed URL. |

A cancelled or disconnected job may already have changed files. Check for effects before retrying a lost or unknown job. Fabric never resubmits an uncertain command. The local history can include sensitive output. Starting another tracked job expires finished entries at seven days and retains up to 99 earlier finished jobs. Active jobs are protected. The dashboard displays the submitting home's history and current provider capacity. Once the provider has two samples at least a second apart, it also shows the percentage of host CPU time spent busy between samples. This includes work outside Fabric.

## Review disk use

```sh
fabric storage
fabric clean --dry-run
fabric clean --budget-mib 4096 --older-than-days 3 --dry-run
fabric clean --budget-mib 4096 --older-than-days 3
```

Storage counts allocated blocks in this Fabric home once per inode. Cleanup considers recognized local root images and image archives, oldest first. It checks build locks and leases again before removal. A zero budget selects all eligible images. The default budget is 16 GiB, with a seven-day lifetime from build time. Set `FABRIC_CACHE_MIB` and `FABRIC_CACHE_DAYS` to change these defaults. Tracked image and root runs apply this policy after completion, including on failure or cancellation. Active or shared files can keep usage above budget. Fabric keeps older images without verified file identities, incomplete builds and unexpected files. Cleanup leaves provider storage, environments, snapshots, projects and Docker's own data alone. Remove stopped environments and snapshots explicitly.

## Keep existing scripts

The original `fabric run -- COMMAND` form keeps explicit mounts and avoids the automatic project and job history. Existing `--mount` arguments and the explicit portable preset also suppress the automatic project mount. Add `--project DIR` to request one. Use `--no-project` for a tracked job without the project. [Trusted workspace shells](operators/workspace-shell.md) run as the provider's OS user and require separate approval. `fabric env shell NAME` opens a guest terminal.
