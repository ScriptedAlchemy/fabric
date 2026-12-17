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

With `--auto`, Fabric first needs a successful local result. If the most recent matching run has an unknown or lost outcome, the next automatic run stays local. Check the earlier run for side effects before submitting another command. On a later invocation it checks available slots, CPU, guest RAM budget, memory headroom and backends. It can try distribution across the compatible providers and share the project with them. An incompatible or busy member can sit out. It compares elapsed times including startup from up to five recent runs of each kind, using successful results. The key covers the project path, command, arguments, requested resources, guest options, image reference and network choice. It does not fingerprint your source tree or the contents behind a mutable tag. After a failed distributed attempt or one without remote work it stays local until you explicitly try distribution again. No command is repeated for calibration. Use `fabric explain JOB` to see the decision.

## Choose a toolchain and network

```sh
fabric run npm test -- --runInBand
fabric run --on beta --image my-project:deps python -m pytest
fabric run --no-project --network direct cat /proc/net/dev
```

Fabric options go before the executable. Everything after it goes to the program. The project forms of `node`, `npm`, `npx` and `corepack` infer `node:24-bookworm`. Python, Python 3 and pip infer `python:3.13-bookworm`. These [images](operators/images-and-roots.md) require Docker on the submitting machine and native VM support at the destination. Fabric can pull the image on the host. Prepare dependencies for Linux before running the command. Fabric does not install project dependencies. An explicit image or root wins. Other commands use the stock guest unless you supply a toolchain.

Guests default to `--network isolated`, with only loopback networking. `--network direct` gives a guest outbound access to networks accessible to its host. Host loopback forwarding is disabled, so a host service must listen on an address the guest can reach. Direct networking works with local Wasm and native guests, Docker images, prepared roots, `fabric run --preset fleet` jobs and Span members. A native direct guest gets a NAT interface, an IPv4 default route and a resolver in its private overlay; image and root bytes do not change. A Wasm direct guest uses host sockets.

`--network direct` cannot be combined with `--auto`. With `--on NAME`, that provider must have opted in; `--preset fleet` considers only providers that have opted in; a Span (`--distributed` or `fabric span`) requires every selected member to opt in. Operators opt a provider in with `fabric up --allow-guest-network`, `fabric join --allow-guest-network` or `fabric service install ... --allow-guest-network`. `fabric status` shows `direct network approved` and its JSON includes `directNetworking: true`. A provider refuses a direct job before reserving CPU or memory, allocating a work disk or booting. Guests get only the network they request. Guest receipts include `network` when a network was requested, and job history records the choice.

For a stock local project command, omitting placement with `--network direct` selects the portable Wasm guest and keeps the project mount. Use `--local` or `--preset local` for a local native guest (a stock guest falls back to Wasm when native is unavailable), or pass `--image` or `--root`. A project command that infers a Node or Python image keeps that image; for example, `fabric run --network direct npm install` runs the Node image in the local native VM. To supply your own tools in the stock guest with direct networking, use `--preset portable --project . --network direct`. Provider communication and image pulls use the host network independently.

## Follow a job

A project run prints its job ID on the report stream, normally stderr. In a terminal, Fabric summarizes the receipt. Use `fabric inspect JOB` for the full record. Redirect stderr or pass `--report-fd` to capture the JSON receipt.

Use `fabric logs last` and `fabric explain last` for the most recent job in this Fabric home. Use the full ID or any unique prefix from `fabric ps` in another terminal with the same Fabric home.

| Command | What you get |
| --- | --- |
| `fabric top` | Current provider reservations and active jobs. `--watch` refreshes the display. `--json` gives one snapshot of the active jobs. |
| `fabric ps` | Active and recent jobs, status, elapsed time and placement. |
| `fabric explain JOB` | Placement reason, elapsed time, failure and exit code when available. |
| `fabric inspect JOB` | JSON including resource requests and any receipt, timings or process statistics. |
| `fabric logs JOB` | Use `--follow` or `-f` to stream new bytes until the job ends or its log fills. The log retains combined stdout and stderr, up to the first 1 MiB. Live output to the original terminal continues past that limit. |
| `fabric cancel JOB` | Ask that job's submitting process to stop it. Check the final state with `inspect`. |
| `fabric dashboard` | A private [loopback dashboard](federated-control.md). Open the printed URL. |

`fabric logs JOB --json` returns `output`, `encoding` and `clipped`. Valid UTF-8 uses `utf8`. For other bytes the CLI and dashboard label the output as `base64`. Plain `fabric logs JOB` writes the retained bytes unchanged.

For a command that started in a local native VM, `inspect` reports user plus system CPU time in `resources[].cpuMs` and peak resident memory in `maxRssKiB` when available. Wasm guests omit these measurements.

A cancelled or disconnected job may already have changed files. Check for effects before retrying a lost or unknown job. Fabric never resubmits an uncertain command. The local history can include sensitive output. Starting another tracked job expires finished entries at seven days and retains up to 99 earlier finished jobs. Active jobs are protected. SQLite clears deleted records and reuses freed pages. Fabric compacts an idle history when at least 4 MiB and a quarter of its pages are free. This does not erase copies in backups or snapshots.

The dashboard displays the submitting home's history and current provider capacity. Once the provider has two samples at least a second apart, it also shows the percentage of host CPU time spent busy between samples. This includes work outside Fabric.

## Review disk use

```sh
fabric storage
fabric clean --dry-run
fabric clean --budget-mib 4096 --older-than-days 3 --dry-run
fabric clean --budget-mib 4096 --older-than-days 3
```

Storage counts allocated blocks in this Fabric home once per inode. If Fabric cannot read part of the inventory, it marks totals incomplete and lists the affected paths. In JSON, check `incomplete` and `unreadablePaths`.

Cleanup checks file identities, build locks and leases before removal. It can release verified leases left by dead processes. It first reclaims abandoned builds and quarantined files whose ownership it can still verify, then considers idle root images and image archives, oldest first. A zero budget selects all eligible images. The default budget is 16 GiB, with a seven-day lifetime from build time. Set `FABRIC_CACHE_MIB` and `FABRIC_CACHE_DAYS` to change these defaults. Tracked image and root runs apply this policy after completion, including on failure or cancellation. Active or shared files can keep usage above budget. Fabric preserves files with missing ownership records, changed identities or unrecognized hard links. Cleanup leaves provider storage, environments, snapshots, projects and Docker's own data alone. Remove stopped environments and snapshots explicitly.

If a distributed command's submitting process dies, `fabric clean --dry-run` also lists its recorded temporary directories. Run `fabric clean` with the local provider available. Fabric verifies the original directory and checks that its publication has ended before deleting it. If it cannot confirm withdrawal, restore the provider and retry. For an interrupted named environment, use `fabric env stop NAME`.

A new independent distributed command also starts one bounded sweep for `span-run-*` scratch directories. It removes only directories whose private owner record is intact, whose recorded PID is dead, whose identity and path have not changed, and whose owner record is at least `FABRIC_SCRATCH_DAYS` old. The default is seven days; set `FABRIC_SCRATCH_DAYS=0` to expire verified dead owners immediately with no age grace. Invalid values prevent the command from starting. The sweep never touches named environment scratch, inventory or dry-run output, and it keeps a directory when the provider does not confirm withdrawal within the shared sweep deadline. Explicit `fabric clean` keeps its existing behavior and waits for withdrawal without the automatic sweep deadline.

## Keep existing scripts

For a project command, put program arguments after the program name, as in `fabric run npm test -- --runInBand`. If you need a leading separator, choose access explicitly with `fabric run --project . -- npm test` or `fabric run --no-project -- uname -sm`. The portable preset and explicit mounts already omit the automatic project mount. Every run records a job, including commands with a leading separator. Add `--project DIR` to request one. Use `--no-project` for a tracked job without the project. [Trusted workspace shells](operators/workspace-shell.md) run as the provider's OS user and require separate approval. `fabric env shell NAME` opens a guest terminal.
