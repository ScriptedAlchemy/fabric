# Run a project from one terminal

[Install Fabric](setup.md), open a project directory and try a command that uses only the stock Linux tools.

```sh
fabric run sh -ec 'pwd; ls -a'
fabric ps
```

The first command runs in a fresh Linux guest. It sees your **live, writable** directory at `/workspace`, including hidden files, Git metadata and any secrets in the project. Writes survive the guest. A command sent to one fleet provider gets a [private copy](#copied-and-live-project-files) instead. Use `--project DIR` to choose another directory or `--no-project` to keep files out. For a private working copy that you can resume later, [create an environment](environments.md). Only give trusted machines access to project files.

## Linked Git worktrees

In a linked worktree, `.git` is a file that names a Git directory outside the project. Fabric also shares that directory and the repository's common Git directory with the same machines, **read-only**, at the paths the `.git` file and its `commondir` name, so `git status`, `git log` and `git diff` in the guest see what you see on the host. Commands that write Git state, such as `git commit`, `git fetch` or `git checkout`, fail with a read-only error, and the common directory also exposes the repository's other branches and worktrees. Guest Git trusts only `/workspace` and those directories. The dry run lists them. If a Git directory overlaps a path the guest needs, such as `/tmp` in a Span, Fabric refuses before it shares anything. Use [`fabric dev`](environments.md) there for a private copy with its own Git directory.

## Choose where to run

Try `fabric run --dry-run npm test` to preview the runtime, mount permissions, placement and network without starting a guest, recording a job or pulling an image. Add `--json` for a machine-readable plan. The plan makes no reservation. Admission, image availability and file access are checked at launch.

To check a live fleet without submitting work, ask for a snapshot.

```sh
fabric run --dry-run --check-providers --preset fleet --no-project --cpus 4 --memory-mib 2048 -- uname -sm
```

Each provider reports `available`, `waiting`, `incompatible` or `unknown`. The plan shows the limiting resource and effective runtime when known. For a single guest using the stock filesystem, `availableJobs` estimates how many matching jobs fit the reported slots, CPUs, guest memory budget and host memory headroom. Native disk space, image staging and changes since the sample can still prevent a start. The queue deadline bounds the wait for admission. The timeout bounds the run.

After [enrollment](setup.md), run `fabric status` for names, backends, CPU slots, memory and reasons a machine is unavailable. A machine that runs a provider for two fabrics counts once, under both enrollment names. Each of the following examples submits one command.

| Command | Placement |
| --- | --- |
| `fabric run --local sh check.sh` | This machine, the default. Native VM if ready, otherwise Wasm for stock commands. |
| `fabric run --on beta sh check.sh` | One ready provider named beta. You can also give its full ID. |
| `fabric run --preset fleet sh check.sh` | A provider with compatible capacity, possibly this one. |
| `fabric run --distributed sh check.sh` | A [Span](span.md) across ready providers. Requires at least two. Eligible child processes can run on other members. |
| `fabric run --span -- pnpm test` | [Split independent Vitest files and cases](#split-vitest-tests-across-providers) across Span members. |
| `fabric run --auto sh check.sh` | Decide from this project's recent job history and current offers. |
| `fabric run --requires arm,host=linux sh check.sh` | A ready provider that matches every [requirement term](placement.md#requirement-terms). |

`fabric on arm -- COMMAND` takes the same terms without mounting the project. If no ready provider matches, the command stops before sharing anything. [Choose a machine](placement.md) lists the terms and what to check when nothing matches.

With `--distributed`, Fabric selects at least two ready providers that can admit the guest. It skips providers without a slot, enough CPUs, the requested guest budget or space to stage a missing root. A sized image or root also needs the requested live memory on each provider. Combine `--distributed --requires host=linux` to use only Linux hosts. Explicit provider lists keep every named member.

The command starts once. A single process sees its own guest's CPUs. To give the scheduler parallel work, run independent commands concurrently in the script. Use `--cpus` and `--memory-mib` to set each guest's size. [Sizing and backend limits](reference.md#four-presets) apply. Use `fabric span --provider NAME` with explicit exports to limit the set of members.

With `--auto`, Fabric first needs a successful local result. If the most recent matching run has an unknown or lost outcome, the next automatic run stays local. Check the earlier run for side effects before submitting another command. On a later invocation it checks available slots, CPU, guest RAM budget, memory headroom and backends. It can try distribution across the compatible providers and share the project with them. An incompatible or busy member can sit out. It compares the median elapsed time including startup for local runs and each available provider count, using up to five recent successful runs per choice. Only Span receipts with verified provider counts and successful remote processes contribute timings. Ties favor local execution, then fewer providers. After three more comparable completions, Fabric can try a smaller unmeasured group on a later invocation. When only a subset is needed, it favors idle CPU capacity. Explicit `--span` Vitest runs learn their own timings separately. The key covers the project path, command, arguments, requested resources, guest options, image reference and network choice. It does not fingerprint your source tree or the contents behind a mutable tag. After a failed distributed attempt or one without remote work it stays local until you explicitly try distribution again. No command is repeated for calibration. Use `fabric explain JOB` to see the decision.

Use `fabric run --project . --no-profile -- COMMAND` to mount the directory without reading `fabric.ts` or inferring a toolchain image. Choose the runtime explicitly if the stock guest lacks your tools. [Remote tasks](remote-tasks.md) use this mode when granted project files.

### Copied and live project files

```sh
fabric run --on gx10 --root dev.tar -- pnpm test
fabric run --on gx10 --root dev.tar --output dist/report.json -- pnpm build
fabric run --on gx10 --root dev.tar --live -- pnpm install
```

A command placed on one fleet provider, with `--on`, `--requires`, `--preset fleet` or an automatic fleet choice, runs on a private copy of the project. The guest unpacks it at `/workspace` on its own disk, so reading many small files costs no network round trips. Fabric prints `fabric: copied N files, B bytes in T ms, sha256 DIGEST` before the guest starts.

The copy holds what Git shows: tracked files and untracked files no ignore rule covers, as they are on disk. Fabric streams unchanged tracked files from Git's object store and reads the rest from disk. A directory outside Git is copied whole except for `node_modules` directories. Ignored files such as `node_modules` and build output from this machine stay behind, so the root, image or command must supply Linux dependencies. A `.git` directory is mounted read-only at `/workspace/.git`, and a linked worktree keeps its `.git` file. Keep the project unchanged until the copy line appears. A file that changes while Fabric reads it refuses the run. The guest needs `/bin/sh`, `dd`, `stat` and `tar`, and a user that can create `/workspace`. A native VM keeps the copy on its work disk, and a Wasm guest keeps it in guest memory.

Writes stay in the guest and disappear when it exits. Name each file you want back with `--output`. After the command exits 0, Fabric prints `fabric: published N outputs to DIR`, where `DIR` is `artifacts/JOB` in your Fabric home, as for a [frozen check](environments.md#check-a-frozen-copy-and-keep-its-outputs). An output missing after a zero exit fails the job, and the copy leaves out a declared output so that an old file cannot pass as a new one. `--live` mounts the directory itself read-write, as local runs, Spans, `fabric prepare` and [tasks granted project files](remote-tasks.md) always do.

Copying is the default because it pays for itself on file-heavy work. From a Mac Studio to a GX10, the 1,591 tests of T3 Code's shared package took a median 117 s end to end over the live mount and 41 s on the copy, in [three alternating runs each](../demos/cluster/results/project-copy-t3-shared-2026-12-19.json). Vitest itself took 91 s and 10 s. Copying 42,055 files, 486 MB, took 15 to 34 s on the Mac, which shared a thread with hashing the 7 GB root archive. The copy alone took 3.9 s, and the guest fetched and unpacked it in about 3 s. Both machines carried other work, the GX10 at load 17 to 72 and the Mac at 18 to 53. The numbers do not show a quiet machine, a smaller project or one with large ignored outputs.

### Split Vitest tests across providers

Use `--span` only if both test files and individual cases can run independently. Fabric relies on you to check this. Each member can load the same module and repeat its setup and teardown. If tests depend on order, reset a shared database, or write the same files, use `fabric run --distributed pnpm test` to start the suite once. Span distributes test processes across guests. It cannot split a computation across GPUs.

Prepare pnpm and the project's Linux dependencies before the run. The package must use Vitest 5 with the exact `test` script `vitest run` and no `pretest` or `posttest` hooks. Use `pnpm test` or `corepack pnpm test` without arguments. Omit `--stdin` and `--mount`. Fabric reserves `FABRIC_*`, `VITEST*`, `NODE_OPTIONS`, `CI`, and `TMPDIR` and rejects `--env` overrides for them.

By default, `--span` shares the current directory read-only with all eligible members before test discovery. Use `--project DIR` to choose another directory. Each shard copies the working directory to its own guest disk. Its writes disappear at exit. Leave enough space for two copies per member if a file splits by case.

```sh
fabric run --span --project . -- pnpm test
```

To run without sharing the live directory, prepare a [root filesystem archive](operators/images-and-roots.md) with Node, pnpm, the project, and its dependencies. Set `--cwd` to the package directory inside the guest.

```sh
fabric run --span --no-project --root project.tar --cwd /app -- pnpm test
```

Fabric first assigns whole files to members. On later runs, Fabric uses timings from the latest successful matching job to decide whether to split the slowest file by case. It keeps files whole if the file list changes or the recorded case names or line numbers are ambiguous.

If discovery fails or fewer than two files qualify, Fabric stops before running tests. Vitest runs in CI mode with snapshot updates and pnpm’s automatic dependency installation disabled. A failed shard or a missing, duplicate, or mismatched result fails the job. After launch, Fabric never retries the tests.

## Choose providers for a repository

Most repositories need no configuration. Fabric infers a toolchain from the program and a package manager from the lockfile. To share defaults, put `fabric.ts` in the project root. This example chooses a two-member Span.

```ts
export const project = {
  image: "node:24-bookworm",
  cpus: 2,
  memoryMiB: 2048,
  prepare: ["npm", "ci"],
  placement: { span: ["alpha", "beta"] },
};
```

Fabric reads `export const project` without running the module or loading its imports. Write literal values directly in the object. Computed keys, variables, spreads, repeated keys and unknown settings are refused. You can use `as const` or `satisfies`. No build or package install is needed. To migrate an existing settings object, put `export const project =` before it in `fabric.ts` and remove the old settings file. Fabric reads only `fabric.ts` for these defaults.

The image and size apply automatically. Explicit command flags win. Run the preparation command with `fabric prepare` or [`fabric dev --prepare`](environments.md#choose-a-development-image). The file cannot enable outbound networking. A [published task](remote-tasks.md) in the same file declares its own requirements.

Pass `--placement project` to select providers from the file. Choose one of these values for `placement`.

| Value | Where the command runs |
| --- | --- |
| `"fleet"` | One available provider |
| `"auto"` | One available provider, a Span or this machine, chosen at each run as described below |
| `{ on: "beta" }` | One named provider |
| `{ span: ["alpha", "beta"] }` | A Span with at least two distinct providers |
| `{ requires: ["arm", "host=linux"] }` | One provider that [matches these terms](placement.md#keep-the-requirement-with-the-project) |

```sh
fabric run --dry-run --placement project npm test
fabric prepare --dry-run --placement project npm
fabric dev app --placement project
```

With `"auto"`, `fabric run --placement project` sends the command to one ready provider that can admit it. When this project's job history shows that distribution pays off, as with [`--auto`](#choose-where-to-run), it runs a Span across the eligible providers instead. `fabric prepare` always uses one provider. Both commands run on this machine when no provider can admit the guest, when no local provider is running, or when the last matching job ended `unknown` or `lost`. A local run of an image for another platform is refused. `--mount`, `--deadline` and `--network direct` are refused with `"auto"`. `fabric dev` and `fabric env create` save `"auto"` as one fleet provider. `--cpus` and `--memory-mib` still replace the file's size.

Check the proposed providers and mounts before giving access. To install Linux dependencies into the project, review install scripts and remove `--dry-run` from the preparation command. If downloads are required, add `--network direct` before the tool name. For repeated work in a private copy, install dependencies from its [environment shell](environments.md#work-on-a-pr).

Add `cache: true` to keep package manager and build caches in the project between guests.

```ts
export const project = {
  image: "node:24-bookworm",
  prepare: ["pnpm", "install"],
  cache: true,
};
```

`fabric run` and `fabric prepare` then create `.fabric-cache` in the project with mode `0700`, a `.gitignore` that hides it from Git and a `CACHEDIR.TAG`. The guest's npm, Yarn, Bun, Corepack, Turborepo, Cargo and Go caches go under `.fabric-cache/linux-arm64`, or the directory for the guest's platform, so ARM64 and x86-64 guests never share a cache. A pnpm project also keeps its store and registry metadata there. An offline install still needs every required package and lifecycle dependency. If a stock fleet job could run on more than one architecture, Fabric leaves the tool defaults in place. Select an image and platform to share its cache across those runs. Editing a lockfile keeps the cache. Delete `.fabric-cache` to clear it. `cache` accepts only `true`, and Fabric refuses a `.fabric-cache` that is a file or a symbolic link.

On a busy provider, run `fabric quiet 30m` to decline new work from every submitter. Running jobs continue. Automatic and requirement placement skip a quiet provider, and `fabric status` lists it as unavailable with its deadline. A Span or `--on` that names it is refused. Use `fabric quiet status` to see the deadline or `fabric quiet off` to end your pause. A fleet update can keep its own pause until it finishes. Fleet ranking considers cached images, free capacity and measured host CPU when available. Admission still belongs to the provider.

## Choose a toolchain and network

```sh
fabric run npm test -- --runInBand
fabric run --on beta --image my-project:deps python -m pytest
fabric run --no-project --network direct cat /proc/net/dev
```

Fabric options go before the executable. Everything after it goes to the program. The project forms of `node`, `npm`, `npx` and `corepack` infer `node:24-bookworm`. Python, Python 3 and pip infer `python:3.13-bookworm`. These [images](operators/images-and-roots.md) require Docker on the submitting machine and native VM support at the destination. Fabric can pull the image on the host. Prepare dependencies for Linux before running the command. Fabric does not install project dependencies. An explicit image or root wins. Other commands use the stock guest unless you supply a toolchain.

Guests default to `--network isolated` and see only loopback. Use `--network direct` to request outbound connections. Host routes, VPN policy and network filters still apply. Provider communication and image pulls use the host network independently.

- **Apple Virtualization** connects each guest to its own helper through a private socket pair. The helper uses the macOS system resolver for DNS A and AAAA queries. It opens ordinary host sockets for outbound IPv4 TCP and UDP. An AAAA response does not provide an IPv6 route. The helper rejects connections to loopback, link-local addresses and the Mac's own IP addresses. It opens no host listener, binds to no specific network interface and leaves host DNS and routes unchanged.
- **QEMU** uses user-mode networking. DHCP supplies the guest's IPv4 route and resolver.
- **Wasm** uses host sockets.

Native guests store their resolver settings in a private overlay. Docker images and prepared roots stay unchanged.

You cannot use `--network direct` with `--auto`. `--on NAME` requires that provider to opt in. `--preset fleet` considers only opted-in providers. Automatic `--distributed` selection skips providers without approval. Explicit lists and `fabric span` require approval from every selected member. Operators opt in with `fabric up --allow-guest-network`, `fabric join --allow-guest-network` or `fabric service install ... --allow-guest-network`. `fabric status` prints `direct network approved`, and JSON includes `directNetworking: true`. A provider refuses a direct job before reserving CPU or memory, allocating a work disk or booting. Guests receive only the requested network. Receipts include `network` when requested, and history records the choice.

For a stock local project command, omitting placement with direct networking selects portable Wasm and keeps the project mount. Use `--local` or `--preset local` for a local native guest. Stock commands fall back to Wasm when native is unavailable. Pass `--image` or `--root` for another runtime. A command that infers a Node or Python image keeps that image, so `fabric run --network direct npm install` runs the Node image in the local native VM. To use your own tools in the stock guest with direct networking, pass `--preset portable --project . --network direct`.

## Follow a job

```sh
id=$(fabric submit --preset fleet sh check.sh)
fabric logs "$id" --follow
fabric wait "$id"
```

The ID confirms that the submitter recorded the job. If other processes keep the job history busy, the job starts anyway and `submit` prints the ID to stderr at once, then to stdout when the job is recorded. If the job ends without a record, `submit` prints its ID and outcome and exits 0. `fabric wait` does not know such a job. Keep the submitting machine online. Closing this terminal after receiving the ID leaves the job running. Interrupting `wait` only stops waiting. `fabric wait ID --json` prints the final record. A confirmed exit normally returns the program's code. Missing exit confirmation or failed cleanup after a zero exit returns 125. The job record retains a confirmed guest exit even if cleanup failed. Check the record to distinguish a guest exit of 125 from an unknown outcome. Use `fabric cancel ID` to request cancellation. Inspect uncertain effects before resubmitting.

A project run prints its job ID on the report stream, normally stderr, and ends with an exit line that gives the guest's exit status, provider, backend and time. A job whose history record could not be written keeps its own exit code, and a warning on stderr says that the record is incomplete or missing. The command waits up to a minute for a busy history, and Ctrl-C ends that wait. Use `fabric inspect JOB` for the full record. Pass `--report-fd` to capture the JSON receipt as it is written.

Use `fabric logs last` and `fabric explain last` for the most recent job in this Fabric home. Use the full ID or any unique prefix from `fabric ps` in another terminal with the same Fabric home.

| Command | What you get |
| --- | --- |
| `fabric top` | Current provider reservations and active jobs. `--watch` refreshes the display. `--json` gives one snapshot of the active jobs. |
| `fabric ps` | Active and recent jobs, status, elapsed time and placement. |
| `fabric explain JOB` | Placement reason, network mode, elapsed time and the recorded job exit code when available. |
| `fabric inspect JOB` | JSON including resource requests and any receipt, timings or process statistics. |
| `fabric logs JOB` | Use `--follow` or `-f` to stream new bytes until the job ends or its log fills. The log retains combined stdout and stderr, up to the first 1 MiB. Live output to the original terminal continues past that limit. |
| `fabric cancel JOB` | Ask that job's submitting process to stop it. Check the final state with `inspect`. |
| `fabric dashboard` | A private [loopback dashboard](federated-control.md). Open the printed URL. |

The first line names the submitted command or image. A launch failure or a wrapper can determine the job status. When you submit a shell script, Fabric reports the shell's exit code. A successful final `echo` can hide a failed test. Use `exec` for a single command or save the test status with `status=$?` and finish with `exit "$status"` after printing diagnostics.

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

Fabric records each home it uses in `~/.local/state/fabric/homes`, or under `XDG_STATE_HOME`. `fabric storage` lists the other homes on this machine with their size, last use and whether a provider answers there, so one that nothing uses any more can be found. `fabric clean` does not remove homes: one can hold environments and an enrollment. A home from an older build is recorded the next time Fabric uses it.

Cleanup checks file identities, build locks and leases before removal. It can release verified leases left by dead processes. It first reclaims abandoned builds and quarantined files whose ownership it can still verify, then considers idle root images, image archives and the workspace archives of `fabric groups`, oldest first. A zero budget selects all eligible images. The default budget is 16 GiB, with a seven-day lifetime from build time. Set `FABRIC_CACHE_MIB` and `FABRIC_CACHE_DAYS` to change these defaults. Tracked image and root runs apply this policy after completion, including on failure or cancellation. Active or shared files can keep usage above budget. Fabric preserves files with missing ownership records, changed identities or unrecognized hard links. Cleanup leaves provider storage, environments, snapshots, projects and Docker's own data alone. Remove stopped environments and snapshots explicitly.

`fabric clean` also removes what killed commands left in `FABRIC_HOME/staging`, such as project copies and job inputs. Each directory there names the process that made it and goes once that process has ended. Builds from before December 2026 did not record a process, so their directories go after seven days without use. A directory stays while a provider still exports it, or while it holds the home of a provider that still answers. A running provider from before this check cannot say what it exports, so staging stays until that provider is updated. The preview lists each directory with its size, the reason it can go and when it was last used. `--budget-mib` and `--older-than-days` apply to cached images only.

`fabric clean` also removes `FABRIC_HOME/builds`, the copies of Fabric that a service ran from, once no service runs or starts in that home and no replaced build is still ending there. The preview counts only the space that this frees, because the copies share files with the installation. Directories that an interrupted setup, enrollment or speed benchmark left at the top of the home go after seven days.

Providers keep Git objects for jobs in `~/.cache/unkernel-fabric/machine`, or in `FABRIC_MACHINE_DIR`. All Fabric homes of one user share it. `fabric clean` removes a repository there after seven days without a checkout, and the checkouts of providers that have ended. It skips a repository that a provider is reading. The same directory holds named caches. `fabric clean` removes a cache that no job opened for seven days, unless a job is reading it. A cache has no size limit of its own yet.

Small records that only save reading an archive, a workspace or a registry again, in `root-digests`, `group-archives` and `image-documents`, go seven days after they were written.

If a distributed command's submitting process dies, `fabric clean --dry-run` also lists its recorded temporary directories. Run `fabric clean` with the local provider available. Fabric verifies the original directory and checks that its publication has ended before deleting it. If it cannot confirm withdrawal, restore the provider and retry. For an interrupted named environment, use `fabric env stop NAME`.

A new independent distributed command also starts one bounded sweep for `span-run-*` scratch directories in `FABRIC_HOME/staging/span` and in [`FABRIC_HOME/span-scratch`](span.md#put-shared-files-on-a-data-volume). It removes only directories whose private owner record is intact, whose recorded PID is dead, whose identity and path have not changed, and whose owner record is at least `FABRIC_SCRATCH_DAYS` old. The default is seven days. Set `FABRIC_SCRATCH_DAYS=0` to expire verified dead owners immediately with no age grace. Invalid values prevent the command from starting. The sweep never touches named environment scratch, inventory or dry-run output. It keeps a directory when the provider does not confirm withdrawal within the shared sweep deadline. Explicit `fabric clean` keeps its existing behavior and waits for withdrawal without the automatic sweep deadline.

## Remove Fabric from a machine

```sh
fabric uninstall --dry-run
fabric uninstall
```

`fabric uninstall` lists what Fabric has on this machine for your user and asks before it removes anything: the installed service, every [recorded home](#review-disk-use) with its enrollment, environments and caches, the caches that homes share, the service log and an installation made by `install.sh`. Without a terminal it needs `--yes`. A line that says `WORK IS LOST` names environments, snapshots or published outputs that go with a home.

- It refuses, and removes nothing, while any Fabric process runs outside the installed service. Stop those first. A provider in a systemd unit of your own has to be stopped and disabled there, and the unit file is yours to remove.
- In a home it removes only the names that Fabric writes. Other files stay, and so does the directory that holds them. It does not follow a link such as `span-scratch` and prints where the link led.
- A directory without a readable Fabric identity is not touched.
- Homes that Fabric last used before it kept records are not found. Run `FABRIC_HOME=DIR fabric uninstall` for one of those.
- If the service or a unit set `FABRIC_MACHINE_DIR`, `XDG_CACHE_HOME` or `XDG_STATE_HOME`, set the same value here.
- The fabric's seed keeps listing the machine until you run the `fabric revoke` command that the list prints.
- Docker's images, a global npm installation and `.fabric-cache` directories in projects stay.

## Keep existing scripts

For a project command, put program arguments after the program name, as in `fabric run npm test -- --runInBand`. If you need a leading separator, choose access explicitly with `fabric run --project . -- npm test` or `fabric run --no-project -- uname -sm`. The portable preset and explicit mounts already omit the automatic project mount. Every run records a job, including commands with a leading separator. Add `--project DIR` to request one. Use `--no-project` for a tracked job without the project. [Trusted workspace shells](operators/workspace-shell.md) run as the provider's OS user and require separate approval. `fabric env shell NAME` opens a guest terminal.

## Run Bazel actions on Fabric

Keep Bazel in charge of the build graph. A local helper accepts Remote Execution API v2 requests over a private Unix socket and submits each cache miss to an enrolled Linux guest. Run the helper outside your project and Fabric home. Choose a short path on a disk with room for the inputs, outputs and cache.

```sh
session=$(mktemp -d /tmp/fabric-bazel.XXXXXXXX)
fabric bazel --socket "$session/exec.sock" --jobs 2
```

Use a disk-backed directory in place of `/tmp` on hosts where it is a memory filesystem. In another terminal set `socket` to the absolute path printed after `unix:`. From a project with Linux-compatible actions, run

```sh
bazel build --remote_executor="unix:$socket" --remote_cache="unix:$socket" \
  --remote_instance_name= --noremote_cache_compression --remote_retries=0 \
  --noremote_local_fallback --spawn_strategy=remote //:target
```

Only trusted local clients should have access. The helper creates a private writable project per action. Each guest needs the requested executable and any tools the action does not upload. Use `--root ARCHIVE.tar --platform linux/arm64` for a prepared ARM64 guest root. The action timeout includes staging and admission. A lost action has no confirmed exit. Check Fabric job history before retrying.

The helper accepts SHA-256 blobs up to 64 MiB each, an empty instance name and uncompressed transfers. It rejects symlink inputs and outputs and platform requirements other than `OSFamily=linux`. Use the existing executor for incompatible actions. Stopping the helper removes its temporary cache. A checkout with Bazel 9 can verify a real action and cache hit with `node scripts/bazel-smoke.mjs "$socket"`.
