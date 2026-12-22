import { environmentNotes, environmentUsage, fleetUpdateUsage, membershipNotes, serviceNotes, serviceUsage,
  shareUsage, shellUsage, workspaceBenchUsage } from "./usage.ts";

export const onboardingHelp = `Usage: fabric [--help] [COMMAND]

Run a Linux guest
  fabric doctor                       check this machine
  fabric run --no-project uname -sm   try Linux without sharing files
  fabric logs last                    read the saved output
  fabric explain last                 see placement and exit status

Work in a project
  fabric run --dry-run COMMAND        preview files, placement and network
  fabric run COMMAND                  mount this directory read-write at /workspace
  fabric run --preset fleet COMMAND   use a private copy on one provider
  fabric prepare --dry-run TOOL       preview dependency installation

Use other machines
  fabric up                           start a provider in this terminal
  fabric init --name alpha            start a provider as a service
  fabric add beta --name beta         enroll a trusted SSH host
  fabric status                       show machines and available capacity
  fabric on arm -- uname -sm          choose a native ARM64 guest

Reuse a guest
  fabric dev                          open a shell for this checkout
  fabric env create dev               create a workspace
  fabric env exec dev -- COMMAND      the first exec starts the guest
  fabric env shell dev                open a shell in it

Explore
  fabric help COMMAND                 details for one command
  fabric help all                     every command and option
`;

const benchFlags = "[--rounds N] [--out DIR] [--json]";
export const benchUsage = `  fabric bench local|portable ${benchFlags}
  fabric bench browser [--build-dir DIR] ${benchFlags}
  fabric bench mount [--across] ${benchFlags}
  fabric bench fleet [--local-providers N] [--backend wasm|native-vm] ${benchFlags}
  fabric bench span --workload mix [--tier base|real] [--remote-job ID]... [--image REF | --root ARCHIVE.tar] [--backend wasm|native-vm] [--provider NAME]... [--local-providers 2|3] [--cpus N] [--timeout DURATION] [--no-warmup] [--max-runs N] [--only ARM,...] [--batch-rounds N] [--matched-controls] ${benchFlags}
  fabric bench span [--workload hash] [--job-mib N] [--backend wasm|native-vm] [--provider NAME]... [--local-providers 2] [--cpus N] [--matched-controls] ${benchFlags}
  fabric bench span --workload command --image REF --output-dir DIR --manifest FILE [--mount EXPORT[@SNAPSHOT]:/guest/path[:ro|rw]] [--matched-controls] -- COMMAND [ARG ...]
  ${workspaceBenchUsage}
  fabric bench speed [--size-mib N] [--local-providers 2] [--out DIR] [--json]`;
const benchHelp = `fabric bench local runs the native and Wasm arms on this host.
fabric bench portable runs the Wasm arm only.
fabric bench browser and fabric bench mount write a schema-2 record.
fabric bench mount compares guest-here with guest-elsewhere on two providers on this machine
and labels the record local-socket. --across runs it on the enrolled providers.
fabric bench speed records hardware ceilings and Fabric and guest paths on enrolled providers.
fabric bench fleet compares one provider with all enrolled providers on 24 digest-checked jobs.
fabric bench span --workload mix runs concurrent programs from a native tools image and checks each against its solo baseline.
Use --tier base for the BusyBox smoke workload on either backend.
Use --remote-job ID once per mix job that must start on a different physical host in each distributed command.
For example, --remote-job browser --remote-job project-test selects two real jobs. A child process or the probe cannot satisfy the request.
The record is rewritten after every run. Rerun with the same flags and --out to continue a series; --max-runs N stops after N runs. --only ARM,... measures only those arms next, alone meaning the solo jobs. --batch-rounds N keeps the batch arm to the first N rounds.
It compares one guest, one guest with the span's total vCPUs, a span and independent fleet guest jobs.
The mix is the measurement. The hash workload is a quick placement check: 80 jobs that each hash --job-mib MiB, 64 by default, with their 80 files verified. Command workloads write below FABRIC_SPAN_OUTPUT.
Fleet jobs request Wasm guests; --backend native-vm requests native VMs and needs every provider to offer one.
Full previews include the guest image for Apple Silicon and Linux ARM64 and x64.
npm selects the matching platform package, including the Apple Virtualization helper on Apple Silicon.
Run fabric doctor to check native support. Linux needs QEMU and KVM. Intel Macs use Wasm.
Browser and mount find the checkout build or installed remote automatically.
Browser also needs Chromium. Use --build-dir to select another build.
Use the checkout CLI for mount --across. Workspace --local-providers needs checkout fixtures.
Workspace --workspace works from an installed CLI when each provider serves a checkout
with the benchmark fixtures and dependencies.
fabric bench exits 0 when every arm passed, 1 when a run failed, 2 on a usage error,
and 3 when an arm was skipped. Speed exits 3 when it could make no measurement.
The report gives the reason for a skip.`;

const providerUsage = "[--name NAME] [--listen IPv4:PORT] [--workspace NAME=DIR] [--application-host MODULE] [--publish-release DIR] [--publish-task FILE] [--memory-budget-mib N] [--memory-floor-mib N] [--work-disk-mib N] [--max-jobs N] [--max-runtime DURATION] [--no-announce] [--allow-guest-network] [--guest-connection-rate N] [--activity-viewer PROVIDER_ID]...";

const usage = {
  build: "  fabric build [--wasm] [--json] [TASK_FILE ...]",
  tasks: "  fabric tasks [--pin PUBLISHER@DIGEST] [--from NAME] [--json]",
  call: "  fabric call TASK [--pin PUBLISHER@DIGEST] [--from NAME] [--project DIR | --workspace NAME] [--dry-run [--json]] [-- ARG ...]",
  bindgen: "  fabric bindgen [--pin PUBLISHER@DIGEST] [--out FILE] [--check]",
  on: `  fabric on REQUIREMENT ... [--project DIR] [RUN OPTIONS] -- COMMAND [ARG ...]
  fabric on REQUIREMENT ... --workspace NAME [--workspace NAME ...] [--image REF] [--cpus N] [--timeout DURATION] [--dry-run [--json]] -- COMMAND [ARG ...]`,
  run: `  fabric run [--dry-run [--check-providers] [--json]] [--auto | --local | --distributed | --span | --on NAME | --requires LIST | --placement project] [--project DIR | --no-project] [--live | --output PATH ...] [--no-profile] [--network isolated|direct] COMMAND [ARG ...]
  fabric run [--preset local|portable|fleet] [--network isolated|direct] [--stdin] [--cpus N] [--memory-mib N] [--image REF | --root ARCHIVE.tar] [--platform linux/ARCH] [--cwd PATH] [--env KEY=VALUE] [--user USER] [--timeout DURATION] [--mount SOURCE:/guest/path[:ro|rw]] [--input [NAME=]FILE] [--deadline DURATION] [--report-fd FD] [--record-fd FD] [-- COMMAND [ARG ...]]`,
  prepare: "  fabric prepare [--dry-run [--json]] [--project DIR] [--on NAME | --requires LIST | --placement project] [--image REF] [--network isolated|direct] TOOL",
  dev: `  fabric dev [NAME] --from-task TASK --pin PUBLISHER@DIGEST [--forward auto|[LOCAL:]PORT]... [--idle-timeout DURATION]
  fabric dev [NAME] [--setup | --prepare] [--forward auto|[LOCAL:]PORT]... [--allow-dispatch [--allow-cuda WORKSPACE --cuda-image DIGEST]] [--fleet | --span | --on PROVIDER | --placement project] [--requires LIST] [--provider NAME]... [--image REF] [--idle-timeout DURATION] [-- COMMAND [ARG ...]]`,
  submit: `  fabric submit [RUN OPTIONS] COMMAND [ARG ...]
  fabric submit --env-name NAME -- COMMAND [ARG ...]
  fabric submit --check NAME [--on PROVIDER] [--base REF] -- COMMAND [ARG ...]`,
  wait: "  fabric wait JOB [--json]",
  quiet: "  fabric quiet DURATION|status|off",
  init: "  fabric init [--name NAME] [--listen IPv4:PORT]",
  add: `  fabric add HOST [--name NAME] [--release DIR]
  fabric add --invite-file FILE [--name NAME] [--listen IPv4:PORT]
  fabric add --available
  fabric add --nearby PROVIDER_ID [--user USER] [--name NAME] [--release DIR]`,
  discover: "  fabric discover [--json]",
  status: "  fabric status [--json]",
  dashboard: "  fabric dashboard",
  agent: `  fabric agent [--project DIR | --environment NAME]
  fabric agent --pin PUBLISHER@DIGEST [--project DIR | --workspace NAME]`,
  env: environmentUsage,
  storage: "  fabric storage [--json]",
  clean: "  fabric clean [--dry-run] [--budget-mib N] [--older-than-days N] [--json]",
  uninstall: "  fabric uninstall [--dry-run] [--yes]",
  ps: "  fabric ps [--json]",
  top: "  fabric top [--watch | --json]",
  logs: "  fabric logs JOB|last [--follow | --json]",
  inspect: "  fabric inspect JOB [--json]",
  explain: "  fabric explain JOB|last [--json]",
  cancel: "  fabric cancel JOB [--json]",
  span: "  fabric span [--provider NAME]... [--origin NAME [--origin-cpus N] [--origin-memory-mib N]] [[--cpus N] [--memory-mib N] | --max-resources] [--backend wasm|native-vm] [--network isolated|direct] [--image REF | --root ARCHIVE.tar] [--platform linux/ARCH] [--mount EXPORT[@SNAPSHOT]:/guest/path[:ro|rw]]... [--cwd PATH] [--env KEY=VALUE]... [--user USER] [--stdin] [--record FILE] [--deadline DURATION] [--report-fd FD] [--record-fd FD] -- COMMAND [ARG ...]",
  image: "  fabric image build RECIPE.mjs --out PATH [--platform linux/ARCH] [--replace] [--json]",
  batch: "  fabric batch FILE [--deadline DURATION] [--json]",
  groups: "  fabric groups PLAN.json --image REF --out NEW_DIR [--workspace DIR [--incremental]] [--deadline DURATION] [--json]",
  doctor: "  fabric doctor",
  ci: "  fabric ci doctor [WORKFLOW] [--job ID]",
  update: "  fabric update --preview COMMIT",
  fleet: `  ${fleetUpdateUsage}`,
  open: "  fabric open [--build-dir DIR] [--no-browser]",
  share: `  ${shareUsage}`,
  unshare: "  fabric unshare NAME",
  bazel: "  fabric bazel --socket PATH [--jobs N] [--root ARCHIVE.tar] [--platform PLATFORM] [--cpus N] [--memory-mib N]",
  bench: benchUsage,
  shell: shellUsage,
  up: `  fabric up [--fabric-name NAME] ${providerUsage}`,
  invite: "  fabric invite --out FILE [--workspace-commands]",
  join: `  fabric join [--invite-file FILE] ${providerUsage}`,
  ls: "  fabric ls",
  route: "  fabric route PROVIDER",
  approve: "  fabric approve PROVIDER_ID --workspace-commands",
  revoke: "  fabric revoke PROVIDER_ID [--workspace-commands]",
  service: serviceUsage,
};

export type Command = keyof typeof usage;

export function isCommand(name: string): name is Command {
  return Object.hasOwn(usage, name);
}

const shareNote = "fabric share exports DIR from the running provider on this machine until interrupted or fabric unshare.";

const guides: Record<Command, string> = {
  ci: "Check a GitHub Actions workflow for migration to fabric-linux. Defaults to .github/workflows/ci.yml. Checks timeouts, hosted-only steps and artifact handoffs without running the workflow or contacting GitHub. Exit 1 means review is needed. This does not check runner availability or authorize a job.",
  doctor: "Check which guests this machine can boot and which network transports it can use. A full preview installs the platform package automatically. Keep npm optional dependencies enabled. Try fabric run --preset portable --no-project -- uname -sm to check Wasm.",
  bazel: "Serve Bazel remote execution on an absolute socket path in a private directory. Only trusted local clients should have access. The action cache lasts until shutdown.",
  build: "Bundle fabric.ts or named task files into a sealed release under your Fabric home. Export a literal task object and a run(args) function. An optional project export supplies local defaults. Use --wasm for portable Rspack (npm required on first use). Add --publish-release DIR to provider startup to serve it, or use --publish-task FILE to build on startup.",
  tasks: "List static task metadata from enrolled providers without executing task JavaScript. Supply a trusted release pin via --pin or FABRIC_PIN.",
  bindgen: "Generate fabric.generated.ts with enrolled provider and workspace names. Supply one trusted --pin to add tasks and application contracts. --out changes the file name. --check checks for missing or stale bindings without writing files. Calls still require live approval and explicit workspace or project grants.",
  call: "Call an approved task using --pin or FABRIC_PIN. --from selects the release provider. The scheduler places the job. Pass task inputs after --, e.g. fabric call train -- --dataset exp-42. --dry-run reads metadata only. A real call runs trusted JavaScript as you. --project grants read-write access. --workspace uses an approved host workspace.",
  on: "Match all terms, separated by commas or spaces. Use arm, x64, linux, native, wasm, host=linux or host=macos. Guests receive no project by default. --project DIR sends a private copy. Add --live to edit the original or --output PATH to keep a file after success. Use fabric run --on NAME to pin a provider.\nFor native macOS tools or CUDA, pass an approved --workspace NAME. Host commands have the provider user's permissions. CUDA checks Python 3 and the driver. With --image, Docker uses the provider's cached image and NVIDIA device 0.\nExamples\n  fabric on arm host=linux --cpus 4 -- uname -m\n  fabric on macos arm --workspace app -- xcodebuild -version\n  fabric on cuda --workspace train --image train:local -- python3 train.py",

  dev: "Use the current directory read-write, including hidden files. Linked Git worktrees get a private import. --setup saves the settings and prints the workspace path without starting a guest. --prepare runs the declared or inferred install before the shell or command. Pass --span for at least two members or --fleet for one. Use --provider twice or more to restrict a Span. Omit NAME to reuse a name derived from this directory. Detach with Ctrl-] and run the same command to reattach. --forward auto discovers shell listeners and prints local URLs. --forward PORT reserves a loopback port even while detached. --from-task uses pinned task settings without executing the task. --allow-dispatch lets guest programs run private checks of this workspace across the enrolled fleet via fabric on TERMS -- COMMAND. CUDA also requires --allow-cuda and --cuda-image for an approved host workspace and pinned image. Use --placement project alone to select providers from the project export in fabric.ts. Use fabric env stop NAME to release capacity.",
  submit: "Start a detached run. The ID confirms registration. Use --check NAME to run alongside an open shell and discard writes. Use fabric logs ID --follow and fabric wait ID. A submitted job has no stdin, so pass files with --input. The submitting machine must remain online.",
  wait: "Wait for a submitted job by ID and return its exit status. Interrupting wait leaves the job running.",
  quiet: "Temporarily decline new jobs on this provider. Existing jobs continue. Example: fabric quiet 30m.",
  image: "Build a root tar from any container image with a JavaScript recipe and Docker, with no Dockerfile. fabric image build RECIPE.mjs --out tools.tar imports RECIPE.mjs, which runs as you, and nothing else imports it. Its default export is { from, platform?, inputs?, setup(image) }. from is any reference Docker pulls, such as ghcr.io/actions/actions-runner:latest. A GitHub-hosted VM label such as ubuntu-latest is not one. setup runs as root in a container with Docker's network: image.install(\"git\") uses the base's package manager, and image.exec([\"program\", \"arg\"], { user, cwd, env, stdin }) runs one explicit argv and fails on a non-zero status. inputs maps a name to a directory whose Git-tracked files are copied to /fabric/inputs/NAME during setup, and /fabric is removed before the save. The tar is written atomically, so a failed or cancelled build leaves nothing at --out, and --replace overwrites an existing file. Use it with fabric run --root tools.tar. The tar holds files only, so pass the --user and --cwd it prints. --json prints the path, SHA-256, size and the base image's configuration.",
  prepare: "Install Linux project dependencies in a guest. This writes to your project and can run install scripts. Review fabric prepare --dry-run npm first. Set project.prepare in fabric.ts to choose the command. Use --placement project to opt into its provider selection. Enable outbound access explicitly with --network direct; any remote provider must opt in with --allow-guest-network.",
  init: "Start the first provider as a per-user service. From a full npm preview, Fabric verifies the signed release and installs the service runtime under FABRIC_HOME/service automatically. Use fabric status to check capacity. For a foreground provider, use fabric up instead.",
  add: "Run fabric add HOST on the seed using a trusted SSH alias that connects without prompting. If the peer needs Fabric, it gets the same release. Check fabric status after enrollment.\nFor LAN discovery run fabric add --available on the new machine, then fabric discover here. Verify its ID before pairing. Guest access is separate from host workspace permission.",
  discover: "Show nearby machines, including those waiting to pair. Use fabric status for enrolled machines. Fabric looks up a changed seed port automatically on the LAN and at known addresses, including Tailscale.",
  update: "Update a managed installation to a signed preview from main. Use the full 40-character commit SHA. Fabric verifies the tarballs and package versions and runs fabric doctor before swapping the installation. The command path and enrollment stay the same.\nThen run fabric service restart. The new build takes new work at once and running jobs finish on the old one. Use fabric fleet update from the seed to update every provider. For a global npm CLI, repeat the npm install command with the new SHA.",
  fleet: "Run fabric fleet update COMMIT on the seed with a signed preview’s full 40-character SHA. Only managed services accept updates, from their seed or themselves. Use --providers beta,gamma to select names or IDs. If an older provider lacks fleet updates, install the same preview on each host and restart the seed first.\nProviders update one at a time, this machine last. Each verifies the packages and starts the new build beside the old one. The new build takes new work at once. The old one exits when its jobs end or at --deadline (default 60m). Ctrl-C cancels before the swap.\nFabric then checks the version and boots a guest. A failure rolls back the installation and service. Enrollment stays in place. The command exits 0 when every selected provider is current. Check fabric status for running versions.",
  status: "Show current provider capacity, guest backends and trusted host workspaces. Discovery warnings name the affected Fabric home. Use fabric doctor for this machine's runtime checks.",
  dashboard: "Open the private loopback URL it prints. Keep the token in the URL private. Press Ctrl-C to stop.",
  env: "Use --live DIR for direct edits or --git DIR for a private branch. With one --from, --live or --git directory, use --placement project alone to select providers from fabric.ts. Use env check NAME for private test writes on a native guest.\nCreate a named guest workspace with fabric env create dev --from .\nRun fabric env exec dev -- sh check.sh or fabric env shell dev. Commands reuse the guest.\nStop it before taking a snapshot or removing it. Resume boots a new guest with the same workspace.",
  agent: "Serve coding tools over MCP on stdin and stdout. Use --environment NAME for scoped guest files or --project DIR for a live writable project. With --pin, serve the approved remote tasks instead of general commands. Only grant files or a workspace at startup.",
  ps: "List recent and active jobs submitted from this Fabric home. A unique job ID prefix works with inspect, explain, cancel and logs.",
  top: "Show provider reservations and active jobs. Use --watch for live updates or --json for an active job list.",
  logs: "Read the first 1 MiB of combined stdout and stderr. Use last for the most recent job. Use --follow or -f to stream new bytes until the job ends or its log fills. With --json, encoding is utf8 or base64.",
  cancel: "Request cancellation from the submitting process. For a persistent shell, use Ctrl-] to detach or fabric env stop NAME to stop the guest. Use fabric inspect JOB to confirm the outcome. Writes may already have occurred.",
  inspect: "Show the complete retained job, including placement, exit status, resources and any receipt.",
  explain: "Show where a job ran, why it ran there, what it used and why it failed. Use last for the most recent job. A fleet receipt links the local and provider job IDs. A lost fleet job shows the last confirmed stage. Check for side effects before retrying.",
  storage: "Count disk blocks used in this Fabric home. Run fabric clean --dry-run to review eligible cache entries.",
  clean: "Remove expired and over-budget idle images, abandoned image builds and abandoned Span scratch. Use --dry-run first. A zero budget selects every eligible image. Leased images, environments and projects are protected.",
  uninstall: "Remove Fabric from this machine for this user: the service, every home it recorded with its enrollment and environments, shared caches and the installation. It lists everything and asks first. It refuses while Fabric runs outside the installed service, and leaves files it did not make.",
  run: `fabric run COMMAND mounts this project read-write at /workspace in a Linux guest. Use --no-project to omit it.
One fleet guest (--on, --requires, --preset fleet) gets a private copy. Writes disappear at exit.
Use --output PATH to keep a file after success in artifacts/JOB in your Fabric home.
Use --live to write to the original directory. Use --project DIR to choose another directory.

Project settings
Set defaults in fabric.ts with export const project = { cpus: 2, placement: "fleet" }.
Use --placement project to apply the provider choice from fabric.ts. Project placement "auto" can select an eligible fleet guest or Span. Set cache: true to keep tool caches in .fabric-cache.
Use --no-profile to skip project settings and toolchain inference. It cannot be combined with --placement project.
Use --dry-run to see placement, file access, networking and time limits without starting a guest or pulling an image.
Add --check-providers to sample fleet offers and runtime caps without reserving capacity.
Options after COMMAND belong to the program. Use fabric ps to find job IDs and fabric explain JOB for placement.

Command input
--input FILE hands the command a file of any size. The guest reads it read-only at /fabric/inputs/NAME, where NAME is
the file's own name or the one given as --input NAME=FILE. Repeat --input for several files, up to 256.
Fabric copies each input into FABRIC_HOME/staging, reports its byte count and SHA-256, records both in the receipt and
removes the copy when the job ends. A fleet guest reads the copy through an export granted to its provider for that job.
--distributed and --span take no --input. For a directory, or data reused across jobs, use fabric share --snapshot and --mount.
A single fleet guest accepts up to 65,536 UTF-16 code units per argument. Pass anything larger with --input.
  fabric run --preset fleet --no-project --input data.bin -- wc -c /fabric/inputs/data.bin
--stdin streams data to a command that reads standard input. fabric submit has none.
  fabric run --preset fleet --no-project --stdin -- wc -c < data.bin

Network
Networking defaults to isolated. --network direct requests outbound access subject to host policy.
On macOS, native guests use the system resolver and host sockets for outbound IPv4 TCP and UDP.
The Mac helper blocks access to host loopback, link-local addresses and the Mac's own IPs. QEMU uses user-mode networking with DHCP.
Direct networking cannot use --auto. With --on NAME that provider must opt in with --allow-guest-network; fleet placement considers only opted-in providers, and a Span requires every selected member to opt in.
A provider refuses a direct job before reserving it, allocating a work disk or booting. Guest receipts include the requested network, and job history records it.

Guest selection
--auto uses previous local and distributed invocations to choose placement. It may share this project with ready providers.
--local stays here. --on pins one provider. --distributed runs a span on providers with room for the guest. Combine it with --requires to narrow the pool.
--span -- pnpm test splits independent Vitest 5 files and cases using the last successful run. It shares this project read-only with eligible native providers unless you use --no-project with a prepared --root or --image.
For other runs with a leading --, choose --project DIR or --no-project unless using --mount or --preset portable. Use fabric shell for a trusted host workspace.
local prefers a native VM and reports when it falls back to Wasm.
portable always uses Wasm.
fleet picks a ready enrolled provider with room for the guest. That provider runs it in its native VM
when it can, otherwise in Wasm, and the receipt says why it fell back.

Resources and files
--cpus and --memory-mib size the guest. A native VM guest may be as large as its host allows, and a
wasm guest takes at most 2048 MiB. Without them a guest gets 2048 MiB.
--image starts a native VM from a Docker image. Use --root with a prepared uncompressed tar.
The image supplies environment, cwd, user and, when no command is passed, entrypoint and command.
--mount .:/work shares a live directory with a local native VM. Append :ro for read-only access.
A bare mount source still names a Fabric export in the fleet preset.
--mount EXPORT@SNAPSHOT:/guest/path mounts a sealed read-only input with local guest caching in the fleet preset.
--root starts the guest in the root filesystem of an uncompressed tar, such as docker export writes.
The first local run of an archive builds a read-only image from it under FABRIC_HOME/roots, and later runs
reuse the image, so a run unpacks nothing. What the guest writes stays in its RAM and is gone when it stops.
--root needs a native VM in the local or fleet preset. Fleet runs stream the archive to the
selected provider on first use and reuse its image by SHA-256.
--platform linux/ARCH selects the image's platform, and a native VM runs only its own. A local run uses
this host's. A fleet run or span uses the one platform its ready native providers run, places the guest only on
providers of that platform, and refuses to choose between several. A fleet run keeps the image's exported
filesystem in FABRIC_HOME/image-archives by image ID and platform, so a later run of the same image exports nothing.
A fleet run or span of a public image named by digest, REPOSITORY@sha256:DIGEST, needs no Docker and uploads nothing:
its providers download the image themselves.
A --root archive chooses its platform from its programs. An explicit --platform must match.
--cwd, --env and --user set the command's working directory, environment and user. Repeat --env to set
several variables. With --root, the user is looked up in the root's /etc/passwd and HOME comes from that entry.
--timeout stops the command after a duration in ms, s, m or h. Without it a local native VM run is
stopped after one hour.
--deadline bounds fleet admission including root staging. Runs with a root or image default to 15m. Stock runs and batches default to 60s.

Output
Run reports go to stderr by default. The last line gives the guest exit status, or the job state when there is
none, with the provider, backend, elapsed time and job ID, as in fabric: exit 0 · alpha native-vm · 1.2 s · fabric explain 1a2b3c4d.
Use --report-fd with an open writable descriptor of 3 or higher to get separate workload stdout, workload stderr,
and reports, which then include the JSON receipt line fabric: receipt {...}. fabric inspect JOB --json also has the receipt.
--record-fd FD writes two JSON lines for programs. The first registers the job ID. The second gives its outcome.`,
  span: `fabric span starts one member guest per selected ready provider. It runs the command in the origin
and places eligible execs on another member when the origin is busy. Repeat --provider to choose members.
--max-resources sizes each guest from its provider's live CPU and RAM offer and per-guest limits.
Use it with --backend native-vm, --image or --root. It replaces --cpus and --memory-mib.
Without --provider, --max-resources selects only machines with capacity for a native Span guest. All members run one platform, linux/arm64 unless --platform or the fleet says otherwise.
--origin-cpus and --origin-memory-mib give the origin a size of its own, such as a small one when it only starts work
on the others. --user runs the command as that user instead of the image's.
Every member receives the same mounts. /tmp, /var/tmp and the command user's home directory are shared by every
member, start with what the root holds there and are removed when the span ends. A --mount at or under one of them
is refused. Owners there are the export's, as on any Fabric export. /dev/shm is private to each member.
Native members also have /span-local for socket files and other IPC on their work disk. Span reserves that path.
An exec whose path, arguments, environment or working directory names a member's private directory stays there.
The rest of the root, /run and /dev are read-only. Mount a read-write export for any output you keep.
A FIFO or a Unix socket cannot be created on span storage. Set TMPDIR to a directory in /span-local for a native
program such as Chromium that needs a temporary Unix socket. One member at a time can map a file on span storage
shared and writable. While it does, the same mmap on another member fails with EAGAIN, which a SQLite database in WAL mode
reports as "disk I/O error" until the first member has closed the database.
--stdin forwards input. --record writes the process records as JSON Lines.
--deadline bounds startup, including waiting for admission and a hello from every member.
Networking defaults to isolated. --network direct requests outbound access for each member. See fabric help run for limits by backend.
Every selected Span provider must opt in with --allow-guest-network and advertise direct networking; otherwise the span refuses before reserving a member, allocating a work disk or booting a guest.`,
  batch: `Batch files accept guest shell commands or JSON objects, one job per line.
In input order, each job's status line is followed by its output, each line prefixed with the job number, provider and stream. --json emits job records and a summary as JSON Lines.`,
  groups: `fabric groups runs each plan command in its own native fleet guest from one image.
Each group declares id, command (argv), cpus, memoryMiB, and outputs with paths relative to /out.
A group can also name a provider and include a sha256 for any output.
--incremental reuses a cached workspace root for small file edits on a local filesystem.
--workspace DIR starts each command in a private copy-on-write /workspace from a stable source directory.
Set changes to a list of relative files or subtrees to publish their differences. Keep NEW_DIR outside DIR.
--deadline bounds the wait for admission. --json emits one report with outcomes and verified hashes.
NEW_DIR is published only after every group succeeds and all outputs are verified.`,
  open: `fabric open serves the browser guest on loopback. When this machine runs a provider, the page also lists
the providers and sends commands to the fleet or to a workspace owner.
Pass --no-browser to print the URL and leave the server running.`,
  share: `${shareNote}
This provider always receives grants for its own exports. --allow adds a recipient provider. Repeat it to add several.
--allow-all-members issues grants to any member, including members that join later. Membership does not grant file access.
fleet places a job with --mount only on a provider that receives grants for every export it mounts.
--mode is rw by default for live exports. --snapshot publishes a read-only copy and prints its snapshot ID.
Keep the source unchanged until the snapshot ID is printed. The copy is not atomic against writes.
--ttl sets how long each job has to bind a mount after its grant is issued. The default is 10m, and the maximum is 24h.
A bound mount lasts until the job ends, the export is withdrawn, or the mount loses its membership lease or peer session.`,
  unshare: shareNote,
  shell: "Run trusted commands as the provider's host user. For an isolated terminal use fabric env shell NAME.",
  bench: benchHelp,
  service: serviceNotes,
  up: "Start the first provider in the foreground. Leave this terminal open and run fabric status in another terminal. Use fabric init for a per-user service. By default Fabric tracks address changes. Use --listen IPv4:PORT for a fixed listener or --no-announce to disable UDP discovery replies.",
  join: "Use an invite file the first time. Run fabric join again to resume saved membership. A running member reports address changes to the seed automatically.",
  ls: "List enrolled providers and their routes. Use fabric status for available capacity.",
  route: "Show how Fabric reaches a provider. Use fabric ls to find provider names.",
  invite: "Write a one-use invite for fabric join. Share it only with the intended provider.",
  approve: "Allow the named provider to run host commands in this machine's registered workspaces.",
  revoke: "Remove a provider from the fleet, or use --workspace-commands to withdraw only its host access.",
};

export function commandUsage(command: Command) {
  const sections = [`Usage\n${usage[command]}`, guides[command]];
  if (command === "env") sections.push(environmentNotes);
  if (command === "up" || command === "join" || command === "service") sections.push(membershipNotes);
  return sections.join("\n\n") + "\n";
}

export function fullHelp() {
  const details = Object.entries(guides).map(([command, guide]) => `fabric ${command}\n${guide}`);
  return [`Usage\n${Object.values(usage).join("\n")}\n  fabric --help`, "Command details",
    ...details, environmentNotes, membershipNotes].join("\n\n") + "\n";
}
