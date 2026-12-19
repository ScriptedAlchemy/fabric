import { bindgenUsage, environmentNotes, environmentUsage, membershipCommands, membershipNotes, membershipUsage, serviceNotes, serviceUsage,
  shareUsage, shellUsage, speedBenchUsage, UsageError, workspaceBenchUsage } from "./src/usage.ts";
import { quietBrokenPipes } from "./src/output.ts";

quietBrokenPipes();

const benchFlags = "[--rounds N] [--out DIR] [--json]";
const benchUsage = `  fabric bench local|portable ${benchFlags}
  fabric bench browser [--build-dir DIR] ${benchFlags}
  fabric bench mount [--across] ${benchFlags}
  fabric bench fleet [--local-providers N] [--backend wasm|native-vm] ${benchFlags}
  fabric bench span --workload mix [--tier base|real] [--remote-job ID]... [--image REF | --root ARCHIVE.tar] [--backend wasm|native-vm] [--provider NAME]... [--local-providers 2|3] [--cpus N] [--timeout DURATION] [--no-warmup] [--max-runs N] [--only ARM,...] [--batch-rounds N] [--matched-controls] ${benchFlags}
  fabric bench span [--workload hash] [--job-mib N] [--backend wasm|native-vm] [--provider NAME]... [--local-providers 2] [--cpus N] [--matched-controls] ${benchFlags}
  fabric bench span --workload command --image REF --output-dir DIR --manifest FILE [--mount EXPORT[@SNAPSHOT]:/guest/path[:ro|rw]] [--matched-controls] -- COMMAND [ARG ...]
  ${workspaceBenchUsage}
  ${speedBenchUsage}`;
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
An installed CLI runs portable, fleet, and the Wasm arm of local. The local native arm needs
a Linux image and, on macOS, a separately built helper.
Browser and mount find the checkout build or installed remote automatically.
Browser also needs Chromium. Use --build-dir to select another build.
Use the checkout CLI for mount --across. Workspace --local-providers needs checkout fixtures.
Workspace --workspace works from an installed CLI when each provider serves a checkout
with the benchmark fixtures and dependencies.
fabric bench exits 0 when every arm passed, 1 when a run failed, 2 on a usage error,
and 3 when an arm was skipped. Speed exits 3 when it could make no measurement.
The report gives the reason for a skip.`;

const jobCommands = ["ps", "top", "logs", "inspect", "explain", "cancel", "wait"];

const onboardingHelp = `Usage: fabric [--help] [COMMAND]

First guest
  fabric run --no-project uname -sm   run Linux without sharing files
  fabric on arm -- uname -sm          choose a native ARM64 guest
  fabric logs last                    read the saved output
  fabric explain last                 see where it ran

Preview a project command
  fabric run --dry-run COMMAND        show files, placement and network
  fabric run COMMAND                  mount this directory read-write at /workspace

Project access
  fabric run --project DIR COMMAND    mount DIR read-write at /workspace
  fabric prepare --dry-run TOOL       preview Linux dependency installation

Set up providers
  fabric doctor                       check this machine
  fabric update --preview COMMIT          install a pkg.pr.new canary
  fabric init --name alpha            start a provider
  fabric add beta --name beta         enroll a trusted SSH host
  fabric status                       show enrolled providers

Reuse a guest
  fabric dev NAME --span              open a live shell across ready machines
  fabric env create dev               create a workspace
  fabric env exec dev -- COMMAND      the first exec starts the guest
  fabric env shell dev                open a shell in it

Explore
  fabric help COMMAND                 details for one command
  fabric help all                     every command and option
`;

const synopsis = `Usage
  fabric build [--wasm] [--json] [TASK_FILE ...]
  fabric tasks [--pin PUBLISHER@DIGEST] [--from NAME] [--json]
  fabric call TASK [--pin PUBLISHER@DIGEST] [--from NAME] [--project DIR | --workspace NAME] [--dry-run [--json]] [-- ARG ...]
${bindgenUsage}
  fabric on REQUIREMENT ... [--project DIR] [RUN OPTIONS] -- COMMAND [ARG ...]
  fabric on REQUIREMENT ... --workspace NAME [--workspace NAME ...] [--image REF] [--cpus N] [--timeout DURATION] [--dry-run [--json]] -- COMMAND [ARG ...]
  fabric run [--dry-run [--json]] [--auto | --local | --distributed | --span | --on NAME | --requires LIST | --placement project] [--project DIR | --no-project] [--live | --output PATH ...] [--no-profile] [--network isolated|direct] COMMAND [ARG ...]
  fabric prepare [--dry-run [--json]] [--project DIR] [--on NAME | --requires LIST | --placement project] [--image REF] [--network isolated|direct] TOOL
  fabric dev [NAME] --from-task TASK --pin PUBLISHER@DIGEST [--forward auto|[LOCAL:]PORT]... [--idle-timeout DURATION]
  fabric dev [NAME] [--setup | --prepare] [--forward auto|[LOCAL:]PORT]... [--allow-dispatch [--allow-cuda WORKSPACE --cuda-image DIGEST]] [--fleet | --span | --on PROVIDER | --placement project] [--requires LIST] [--provider NAME]... [--image REF] [--idle-timeout DURATION] [-- COMMAND [ARG ...]]
  fabric submit [RUN OPTIONS] COMMAND [ARG ...]
  fabric submit --env-name NAME -- COMMAND [ARG ...]
  fabric submit --check NAME [--on PROVIDER] [--base REF] -- COMMAND [ARG ...]
  fabric wait JOB [--json]
  fabric quiet DURATION|status|off
  fabric init [--name NAME] [--listen IPv4:PORT]
  fabric add HOST [--name NAME] [--release DIR]
  fabric add --invite-file FILE [--name NAME] [--listen IPv4:PORT]
  fabric discover [--json]
  fabric add --available
  fabric add --nearby PROVIDER_ID [--user USER] [--name NAME] [--release DIR]
  fabric status [--json]
  fabric dashboard
  fabric agent [--project DIR | --environment NAME]
  fabric agent --pin PUBLISHER@DIGEST [--project DIR | --workspace NAME]
${environmentUsage}
  fabric storage [--json]
  fabric clean [--dry-run] [--budget-mib N] [--older-than-days N] [--json]
  fabric ps [--json]
  fabric top [--watch | --json]
  fabric logs JOB|last [--follow | --json]
  fabric inspect JOB [--json]
  fabric explain JOB|last [--json]
  fabric cancel JOB [--json]
  fabric run [--preset local|portable|fleet] [--network isolated|direct] [--stdin] [--cpus N] [--memory-mib N] [--image REF | --root ARCHIVE.tar] [--platform linux/ARCH] [--cwd PATH] [--env KEY=VALUE] [--user USER] [--timeout DURATION] [--mount SOURCE:/guest/path[:ro|rw]] [--deadline DURATION] [--report-fd FD] [-- COMMAND [ARG ...]]
  fabric span [--provider NAME]... [--origin NAME] [--cpus N] [--memory-mib N] [--backend wasm|native-vm] [--network isolated|direct] [--image REF | --root ARCHIVE.tar] [--platform linux/ARCH] [--mount EXPORT[@SNAPSHOT]:/guest/path[:ro|rw]]... [--cwd PATH] [--env KEY=VALUE]... [--stdin] [--record FILE] [--deadline DURATION] [--report-fd FD] -- COMMAND [ARG ...]
  fabric image build RECIPE.mjs --out PATH [--platform linux/ARCH] [--replace] [--json]
  fabric batch FILE [--deadline DURATION] [--json]
  fabric groups PLAN.json --image REF --out NEW_DIR [--workspace DIR [--incremental]] [--deadline DURATION] [--json]
  fabric doctor
  fabric update --preview COMMIT
  fabric fleet update COMMIT [--providers NAME,...] [--deadline DURATION]
  fabric open [--build-dir DIR] [--no-browser]
  ${shareUsage}
  fabric unshare NAME
  fabric bazel --socket PATH [--jobs N] [--root ARCHIVE.tar] [--platform PLATFORM] [--cpus N] [--memory-mib N]
${benchUsage}
${shellUsage}
${membershipUsage}
${serviceUsage}
  fabric --help`;

const guides: Record<string, string> = {
  bazel: "Serve Bazel remote execution on an absolute socket path in a private directory. Only trusted local clients should have access. The action cache lasts until shutdown.",
  build: "Bundle fabric.ts or named task files into a sealed release under your Fabric home. Export a literal task object and a run(args) function. An optional project export supplies local defaults. Use --wasm for portable Rspack (npm required on first use). Add --publish-release DIR to provider startup to serve it, or use --publish-task FILE to build on startup.",
  tasks: "List static task metadata from enrolled providers without executing task JavaScript. Supply a trusted release pin via --pin or FABRIC_PIN.",
  bindgen: "Generate fabric.generated.ts with enrolled provider and workspace names. Supply one trusted --pin to add tasks and application contracts. --out changes the file name. --check checks for missing or stale bindings without writing files. Calls still require live approval and explicit workspace or project grants.",
  call: "Call an approved task using --pin or FABRIC_PIN. --from selects the release provider. The scheduler places the job. Pass task inputs after --, e.g. fabric call train -- --dataset exp-42. --dry-run reads metadata only. A real call runs trusted JavaScript as you. --project grants read-write access. --workspace uses an approved host workspace.",
  on: "Match all terms, separated by commas or spaces. Use arm, x64, linux, native, wasm, host=linux or host=macos. No files are shared unless requested. --project DIR shares DIR read-write. Use fabric run --on NAME to pin a provider.\nFor native macOS tools or CUDA, pass an approved --workspace NAME. Host commands have the provider user's permissions. CUDA checks Python 3 and the driver. With --image, Docker uses the provider's cached image and NVIDIA device 0.\nExamples\n  fabric on arm host=linux --cpus 4 -- uname -m\n  fabric on macos arm --workspace app -- xcodebuild -version\n  fabric on cuda --workspace train --image train:local -- python3 train.py",

  dev: "Use the current directory read-write, including hidden files. Linked Git worktrees get a private import. --setup saves the settings and prints the workspace path without starting a guest. --prepare runs the declared or inferred install before the shell or command. Pass --span for at least two members or --fleet for one. Use --provider twice or more to restrict a Span. Omit NAME to reuse a name derived from this directory. Detach with Ctrl-] and run the same command to reattach. --forward auto discovers shell listeners and prints local URLs. --forward PORT reserves a loopback port even while detached. --from-task uses pinned task settings without executing the task. --allow-dispatch lets guest programs run private checks of this workspace across the enrolled fleet via fabric on TERMS -- COMMAND. CUDA also requires --allow-cuda and --cuda-image for an approved host workspace and pinned image. Use --placement project alone to select providers from the project export in fabric.ts. Use fabric env stop NAME to release capacity.",
  submit: "Start a detached run. The ID confirms registration. Use --check NAME to run alongside an open shell and discard writes. Use fabric logs ID --follow and fabric wait ID. The submitting machine must remain online.",
  wait: "Wait for a submitted job by ID and return its exit status. Interrupting wait leaves the job running.",
  quiet: "Temporarily decline new jobs on this provider. Existing jobs continue. Example: fabric quiet 30m.",
  image: "Build a root tar from any container image with a JavaScript recipe and Docker, with no Dockerfile. fabric image build RECIPE.mjs --out tools.tar imports RECIPE.mjs, which runs as you, and nothing else imports it. Its default export is { from, platform?, inputs?, setup(image) }. from is any reference Docker pulls, such as ghcr.io/actions/actions-runner:latest. A GitHub-hosted VM label such as ubuntu-latest is not one. setup runs as root in a container with Docker's network: image.install(\"git\") uses the base's package manager, and image.exec([\"program\", \"arg\"], { user, cwd, env, stdin }) runs one explicit argv and fails on a non-zero status. inputs maps a name to a directory whose Git-tracked files are copied to /fabric/inputs/NAME during setup, and /fabric is removed before the save. The tar is written atomically, so a failed or cancelled build leaves nothing at --out, and --replace overwrites an existing file. Use it with fabric run --root tools.tar. The tar holds files only, so pass the --user and --cwd it prints. --json prints the path, SHA-256, size and the base image's configuration.",
  prepare: "Install Linux project dependencies in a guest. This writes to your project and can run install scripts. Review fabric prepare --dry-run npm first. Set project.prepare in fabric.ts to choose the command. Use --placement project to opt into its provider selection. Enable outbound access explicitly with --network direct; any remote provider must opt in with --allow-guest-network.",
  init: "Start this machine as the seed using your per-user service manager. Use fabric status to see its capacity.",
  add: "Use fabric add HOST with a trusted SSH alias. For LAN discovery run fabric add --available on the new machine, then fabric discover here. Verify its ID before pairing. Guest access is separate from host workspace permission.",
  discover: "Show LAN announcements, including machines waiting to pair. Use fabric status to see enrolled machines.",
  update: "Replace the installation made by install.sh with the pkg.pr.new build at a full commit SHA. The installer checks all eight package versions and runs fabric doctor before the installation is swapped in one step. The command path, enrollment and native support stay. An installed Fabric service moves to this installation; run fabric service restart when its provider is idle, or update providers with fabric fleet update from the seed.",
  fleet: "fabric fleet update COMMIT updates enrolled providers one at a time to the pkg.pr.new build at a full commit SHA. Run it on the fabric's seed: a provider accepts an update only from its seed or itself, and only when it runs as the service installed with fabric service install. Each provider stages and checks all eight packages, declines new jobs, and waits until its jobs and peer sessions end, up to --deadline (default 30m). Then it swaps its managed installation, restarts its service, checks that the new version answers and boots a guest, and rolls back to the previous installation if any step fails. The launcher, service settings and enrollment stay. --providers limits the update to names or IDs. This machine's provider goes last. Ctrl-C cancels an update that has not swapped yet. The command prints each provider's result and exits 0 when every provider updated or already ran the commit.",
  status: "Show current provider capacity, guest backends and trusted host workspaces. Use fabric doctor for this machine's runtime checks.",
  dashboard: "Open the private loopback URL it prints. Keep the token in the URL private. Press Ctrl-C to stop.",
  env: "Use --live DIR for direct edits or --git DIR for a private branch. With one --from, --live or --git directory, use --placement project alone to select providers from fabric.ts. Use env check NAME for private test writes on a native guest.\nCreate a named guest workspace with fabric env create dev --from .\nRun fabric env exec dev -- sh check.sh or fabric env shell dev. Commands reuse the guest.\nStop it before taking a snapshot or removing it. Resume boots a new guest with the same workspace.",
  shell: "Run trusted commands as the provider's host user. For an isolated terminal use fabric env shell NAME.",
  agent: "Serve coding tools over MCP on stdin and stdout. Use --environment NAME for scoped guest files or --project DIR for a live writable project. With --pin, serve the approved remote tasks instead of general commands. Only grant files or a workspace at startup.",
  ps: "List recent and active jobs submitted from this Fabric home. A unique job ID prefix works with inspect, explain, cancel and logs.",
  top: "Show provider reservations and active jobs. Use --watch for live updates or --json for an active job list.",
  logs: "Read the first 1 MiB of combined stdout and stderr. Use last for the most recent job. Use --follow or -f to stream new bytes until the job ends or its log fills. With --json, encoding is utf8 or base64.",
  cancel: "Request cancellation from the submitting process. For a persistent shell, use Ctrl-] to detach or fabric env stop NAME to stop the guest. Use fabric inspect JOB to confirm the outcome. Writes may already have occurred.",
  inspect: "Show the complete retained job, including placement, exit status, resources and any receipt.",
  explain: "Show where a job ran, why it ran there, what it used and why it failed. Use last for the most recent job.",
  storage: "Count disk blocks used in this Fabric home. Run fabric clean --dry-run to review eligible cache entries.",
  clean: "Remove expired and over-budget idle images, abandoned image builds and abandoned Span scratch. Use --dry-run first. A zero budget selects every eligible image. Leased images, environments and projects are protected.",
};

const notes = `fabric run COMMAND mounts this project read-write at /workspace in a Linux guest. Use --no-project to omit it.
One fleet guest (--on, --requires, --preset fleet) gets a private copy on its own disk instead and discards its writes.
Name files to keep with --output PATH; they go to artifacts/JOB in your Fabric home. --live mounts the project itself.
A --root archive chooses its own platform from its programs.
Set defaults in fabric.ts with export const project = { cpus: 2, placement: "fleet" }.
Use --placement project to apply the provider choice from fabric.ts. Project placement "auto" can select an eligible fleet guest or Span. Set cache: true to keep tool caches in .fabric-cache.
Use --no-profile to skip project settings and toolchain inference. It cannot be combined with --placement project.
Use --dry-run to see placement, networking and writable mounts without starting a guest or pulling an image.
Options after COMMAND belong to the program. Use fabric ps to find job IDs and fabric explain JOB for placement.
Networking defaults to isolated. --network direct requests outbound access subject to host policy.
On macOS, native guests use the system resolver and host sockets for outbound IPv4 TCP and UDP.
The Mac helper blocks access to host loopback, link-local addresses and the Mac's own IPs. QEMU uses user-mode networking with DHCP.
Direct networking cannot use --auto. With --on NAME that provider must opt in with --allow-guest-network; fleet placement considers only opted-in providers, and a Span requires every selected member to opt in.
A provider refuses a direct job before reserving it, allocating a work disk or booting. Guest receipts include the requested network, and job history records it.
--auto uses previous local and distributed invocations to choose placement. It may share this project with ready providers.
--local stays here. --on pins one provider. --distributed runs a span on providers with room for the guest. Combine it with --requires to narrow the pool.
--span -- pnpm test splits independent Vitest 5 files and cases using the last successful run. It shares this project read-only with eligible native providers unless you use --no-project with a prepared --root or --image.
For other runs with a leading --, choose --project DIR or --no-project unless using --mount or --preset portable. Only fabric shell uses a trusted host workspace.
local prefers a native VM and reports when it falls back to Wasm.
portable always uses Wasm.
fleet picks a ready enrolled provider with room for the guest. That provider runs it in its native VM
when it can, otherwise in Wasm, and the receipt says why it fell back.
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
With --root, --platform places the guest only on providers of that platform.
--cwd, --env and --user set the command's working directory, environment and user. Repeat --env to set
several variables. With --root, the user is looked up in the root's /etc/passwd and HOME comes from that entry.
--timeout stops the command after a duration in ms, s, m or h. Without it a local native VM run is
stopped after one hour.
--deadline bounds fleet admission including root staging. Runs with a root or image default to 15m. Stock runs and batches default to 60s.
fabric span starts one member guest per selected ready provider. It runs the command in the origin
and places eligible execs on another member when the origin is busy. Repeat --provider to choose members.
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
Every selected Span provider must opt in with --allow-guest-network and advertise direct networking; otherwise the span refuses before reserving a member, allocating a work disk or booting a guest.
Batch files accept guest shell commands or JSON objects, one job per line.
In input order, each job's status line is followed by its output, each line prefixed with the job number, provider and stream. --json emits job records and a summary as JSON Lines.
fabric groups runs each plan command in its own native fleet guest from one image.
Each group declares id, command (argv), cpus, memoryMiB, and outputs with paths relative to /out.
A group can also name a provider and include a sha256 for any output.
--incremental reuses a cached workspace root for small file edits on a local filesystem.
--workspace DIR starts each command in a private copy-on-write /workspace from a stable source directory.
Set changes to a list of relative files or subtrees to publish their differences. Keep NEW_DIR outside DIR.
--deadline bounds the wait for admission. --json emits one report with outcomes and verified hashes.
NEW_DIR is published only after every group succeeds and all outputs are verified.
Run reports go to stderr by default. The last line gives the guest exit status, or the job state when there is
none, with the provider, backend, elapsed time and job ID, as in fabric: exit 0 · alpha native-vm · 1.2 s · fabric explain 1a2b3c4d.
Use --report-fd with an open writable descriptor of 3 or higher to get separate workload stdout, workload stderr,
and reports, which then include the JSON receipt line fabric: receipt {...}. fabric inspect JOB --json also has the receipt.
fabric open serves the browser guest on loopback. When this machine runs a provider, the page also lists
the providers and sends commands to the fleet or to a workspace owner.
Pass --no-browser to print the URL and leave the server running.
fabric share exports DIR from the running provider on this machine until interrupted or fabric unshare.
This provider always receives grants for its own exports. --allow adds a recipient provider. Repeat it to add several.
--allow-all-members issues grants to any member, including members that join later. Membership does not grant file access.
fleet places a job with --mount only on a provider that receives grants for every export it mounts.
--mode is rw by default for live exports. --snapshot publishes a read-only copy and prints its snapshot ID.
Keep the source unchanged until the snapshot ID is printed. The copy is not atomic against writes.
--ttl sets how long each job has to bind a mount after its grant is issued. The default is 10m, and the maximum is 24h.
A bound mount lasts until the job ends, the export is withdrawn, or the mount loses its membership lease or peer session.
${benchHelp}
${serviceNotes}
${environmentNotes}
${membershipNotes}
`;

// A note paragraph starts at a line naming its topic and runs until the next topic starts.
// A note line also concerns any other command it names.
const noteTopics: [prefix: string, command: string][] = [
  ["fabric run COMMAND", "run"], ["local prefers ", "run"], ["fabric span ", "span"], ["Batch files ", "batch"], ["fabric groups ", "groups"], ["Run reports ", "run"],
  ["fabric open ", "open"], ["fabric share ", "share"], ["fabric bench ", "bench"],
  ["fabric service ", "service"], ["fabric env create accepts", "env"], ["fabric up, fabric join", "up"],
];

function commandUsage(command: string) {
  const lines = synopsis.split("\n").filter(line => line === `  fabric ${command}` || line.startsWith(`  fabric ${command} `));
  let topic: string | undefined;
  const notesFor = notes.split("\n").filter(line => {
    topic = noteTopics.find(([prefix]) => line.startsWith(prefix))?.[1] ?? topic;
    return line && (topic === command || new RegExp(`\\bfabric ${command}\\b`).test(line));
  });
  if (guides[command]) notesFor.unshift(guides[command]);
  return `Usage\n${lines.join("\n")}\n${notesFor.length ? `\n${notesFor.join("\n")}\n` : ""}`;
}

const fullHelp = `${synopsis}

Command details
${Object.entries(guides).map(([command, guide]) => `fabric ${command}\n${guide}`).join("\n\n")}

${notes}
`;

async function withJobSignals(execute: (signal: AbortSignal) => Promise<number>) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try { return await execute(controller.signal); }
  catch (error) {
    if (controller.signal.aborted) return controller.signal.reason === 130 ? 130 : 143;
    throw error;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}

async function doctor() {
  const [{ checkNative, prepareWasm }, { installed, location, nativeImageArch, nodeAssetBase, bundledMac }] =
    await Promise.all([import("./src/local.ts"), import("./src/build-dir.ts")]);
  process.stdout.write(`Node.js ${process.version}\n${location}\n`);
  const [native, wasm] = await Promise.allSettled([checkNative(), prepareWasm()]);
  if (native.status === "rejected") throw native.reason;
  process.stdout.write(wasm.status === "fulfilled"
    ? `wasm (emulated) ready. Kernel SHA-256 ${wasm.value.wasmKernel}\n`
    : `wasm (emulated) unavailable. ${wasm.reason instanceof Error ? wasm.reason.message : String(wasm.reason)}\n`);
  if (native.value.available) {
    const { hypervisor, imageDigest, pageSize } = native.value;
    const pages = pageSize === undefined ? "" : `. Guest pages ${pageSize / 1024} KiB`;
    process.stdout.write(`native-vm (native) ready via ${hypervisor}. Image SHA-256 ${imageDigest}${pages}\n`);
    if (process.env.FABRIC_NATIVE_IMAGE_DIR === undefined && (await import("@fabric/guest/native-image")).hostPageSize() === 65536 && pageSize !== 65536) {
      process.stdout.write("Using the default image on a 64 KiB-page host. Run scripts/build-native-vm-image.sh arm64-64k to reduce guest page faults.\n");
    }
  } else {
    process.stdout.write(`native-vm (native) unavailable. ${native.value.reason}\n`);
  }
  const [{ detectRdma }, { hostLinks }, { describeTransportLink }] = await Promise.all([
    import("@fabric/guest/rdma"), import("@fabric/contract/transports"), import("./src/membership.ts"),
  ]);
  const { helper, reason } = await detectRdma(nodeAssetBase);
  const devices = new Map(helper?.interfaces.map(link => [link.address, link.roce]));
  for (const link of hostLinks()) {
    const roce = devices.get(link.address);
    process.stdout.write(`Transport ${describeTransportLink(link.address, { ...link, ...(roce && { roce }) })}\n`);
  }
  if (!helper) process.stdout.write(`RoCEv2 unavailable. ${reason}. Fleet roots and mounts use pinned TLS.\n`);
  if (installed && !bundledMac && !native.value.available) {
    const image = `build/native-vm/${nativeImageArch}`;
    process.stdout.write(process.platform === "darwin"
      ? "native-vm needs the unkernel-vz helper and a Linux image, which this package does not ship. " +
        `Build both in a Fabric checkout with npm run build and scripts/build-native-vm-image.sh ${nativeImageArch}, ` +
        `then set UNKERNEL_BUILD_DIR to the checkout's dist and FABRIC_NATIVE_IMAGE_DIR to its ${image}.\n`
      : "native-vm needs a Linux image, which this package does not ship. " +
        `Build it in a Fabric checkout with scripts/build-native-vm-image.sh ${nativeImageArch}, ` +
        `then set FABRIC_NATIVE_IMAGE_DIR to the checkout's ${image}.\n`);
  }
  return wasm.status === "fulfilled" ? 0 : 1;
}

function helpRequested(args: string[]) {
  return args.length === 1 && (args[0] === "--help" || args[0] === "-h");
}

function usageFromArguments(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  if (code.startsWith("ERR_PARSE_ARGS_") || message.startsWith("--rounds") || message.startsWith("Unknown option") || message.startsWith("Option ")) {
    throw new UsageError(message);
  }
  throw error;
}

async function bench(args: string[]) {
  const [mode, ...rest] = args;
  if (mode === undefined || helpRequested(rest)) {
    process.stdout.write(commandUsage("bench"));
    return 0;
  }
  try {
    if (mode === "local" || mode === "portable") {
      const [{ runBenchCommand }, { benchLocations }] = await Promise.all([import(/* webpackIgnore: true */ "@fabric/bench/cli"), import("./src/build-dir.ts")]);
      return await runBenchCommand(mode, rest, benchLocations);
    }
    if (mode === "browser") {
      const [{ browserBenchmarkCommand }, { startBrowserUi }, { buildDir, resultsDir }] =
        await Promise.all([import(/* webpackIgnore: true */ "@fabric/bench/browser"), import("./src/open.ts"), import("./src/build-dir.ts")]);
      return await browserBenchmarkCommand(rest, startBrowserUi, { buildDir, resultsDir });
    }
    if (mode === "mount") {
      const { mountBenchCommand } = await import("./src/bench-mount.ts");
      return await withJobSignals(signal => mountBenchCommand(rest, signal));
    }
    if (mode === "fleet") {
      const { fleetBenchCommand } = await import("./src/bench-fleet.ts");
      return await withJobSignals(signal => fleetBenchCommand(rest, signal));
    }
    if (mode === "span") {
      const { spanBenchCommand } = await import("./src/bench-span.ts");
      return await withJobSignals(signal => spanBenchCommand(rest, signal));
    }
    if (mode === "speed") {
      const { speedBenchCommand } = await import("./src/bench-speed.ts");
      return await withJobSignals(signal => speedBenchCommand(rest, signal));
    }
    if (mode === "speed-worker" && rest.length === 0) {
      const { runSpeedWorker } = await import("./src/speed-worker.ts");
      return await withJobSignals(async signal => {
        await runSpeedWorker(signal);
        return 0;
      });
    }
    if (mode === "workspace") return await (await import("./src/workspace-bench.ts")).workspaceBenchmarkCommand(rest);
  } catch (error) {
    usageFromArguments(error);
  }
  throw new UsageError(`Usage\n${benchUsage}`);
}

async function main([command, ...args]: string[]) {
  if (command === undefined || command === "--help" || command === "-h" || (command === "help" && !args.length)) {
    process.stdout.write(onboardingHelp);
    return 0;
  }
  if (process.env.FABRIC_BAZEL_VERSION && process.env.FABRIC_BAZEL_VERSION !== (await import("./src/build-dir.ts")).version) {
    throw new Error("Fabric changed during a Bazel session. Restart fabric bazel.");
  }
  const commands = ["build", "tasks", "call", "bindgen", "run", "on", "prepare", "dev", "submit", "quiet", "span", "batch", "groups", "doctor", "update", "fleet", "open", "share", "unshare", "shell", "bench", "bazel", "service", ...membershipCommands, ...jobCommands, "storage", "clean", "image", "status", "init", "add", "env", "agent", "discover", "dashboard"];
  if (command === "help") {
    const [topic] = args;
    if (topic === "all" && args.length === 1) {
      process.stdout.write(fullHelp);
      return 0;
    }
    if (!topic || args.length !== 1 || !commands.includes(topic)) throw new UsageError("Use fabric help COMMAND. See fabric help all for the command list.");
    process.stdout.write(commandUsage(topic));
    return 0;
  }
  if (commands.includes(command) && helpRequested(args)) {
    process.stdout.write(commandUsage(command));
    return 0;
  }
  if (command === "init" || command === "add") return withJobSignals(async signal =>
    (await import("./src/setup.ts")).setupCommand(command, args, signal).catch(usageFromArguments));
  if (command === "agent") return withJobSignals(async signal =>
    (await import("./src/agent-tools.ts")).agentCommand(args, signal).catch(usageFromArguments));
  if (command === "build") return withJobSignals(async signal =>
    (await import("./src/task-build.ts")).buildTasks(args, signal).catch(usageFromArguments));
  if (command === "tasks" || command === "call") return withJobSignals(async signal =>
    (await import("./src/task-command.ts")).remoteTasks(command, args, signal).catch(usageFromArguments));
  if (command === "bindgen") return withJobSignals(async signal =>
    (await import("./src/bindgen.ts")).bindgenCommand(args, signal).catch(usageFromArguments));
  if (command === "on") return withJobSignals(async signal =>
    (await import("./src/on.ts")).onCommand(args, signal).catch(usageFromArguments));
  if (command === "dev") return withJobSignals(async signal =>
    (await import("./src/environments.ts")).developmentCommand(args, signal).catch(usageFromArguments));
  if (command === "submit") return withJobSignals(async signal =>
    (await import("./src/submit.ts")).submitCommand(args, signal).catch(usageFromArguments));
  if (command === "quiet") return (await import("./src/quiet.ts")).quietCommand(args).catch(usageFromArguments);
  if (command === "env") return withJobSignals(async signal =>
    (await import("./src/environments.ts")).environmentCommand(args, signal).catch(usageFromArguments));
  if (command === "discover") return (await import("./src/status.ts")).discoverCommand(args).catch(usageFromArguments);
  if (command === "dashboard") return withJobSignals(async signal =>
    (await import("./src/dashboard.ts")).dashboardCommand(args, signal).catch(usageFromArguments));
  if (command === "status") return (await import("./src/status.ts")).statusCommand(args).catch(usageFromArguments);
  if (command === "storage" || command === "clean") return (await import("./src/storage.ts")).storageCommand(command, args).catch(usageFromArguments);
  if (jobCommands.includes(command)) return withJobSignals(async signal =>
    (await import("./src/jobs.ts")).jobCommand(command, args, signal).catch(usageFromArguments));
  if (command === "run" || command === "prepare") return withJobSignals(async signal =>
    (await import("./src/run.ts")).run(args, signal, () => { process.stdout.write(commandUsage(command)); }, command));
  if (command === "image") return withJobSignals(async signal =>
    (await import("./src/image-command.ts")).imageCommand(args, signal, () => { process.stdout.write(commandUsage("image")); }).catch(usageFromArguments));
  if (command === "span") return (await import("./src/span.ts")).spanCommand(args, () => { process.stdout.write(commandUsage("span")); }).catch(usageFromArguments);
  if (command === "batch") return withJobSignals(async signal => (await import("./src/fleet.ts")).batchCommand(args, signal).catch(usageFromArguments));
  if (command === "groups") return withJobSignals(async signal => (await import("./src/groups.ts")).groupsCommand(args, signal).catch(usageFromArguments));
  if (command === "doctor") {
    if (args.length) throw new UsageError("fabric doctor takes no arguments.");
    return doctor();
  }
  if (command === "fleet") return withJobSignals(async signal =>
    (await import("./src/fleet-update.ts")).fleetCommand(args, signal).catch(usageFromArguments));
  if (command === "update") return withJobSignals(async signal =>
    (await import("./src/update.ts")).updateCommand(args, signal).catch(usageFromArguments));
  if (command === "open") {
    await (await import("./src/open.ts")).openCommand(args);
    return 0;
  }
  if (command === "share") return (await import("./src/share.ts")).shareCommand(args);
  if (command === "unshare") return (await import("./src/share.ts")).unshareCommand(args);
  if (command === "shell") return (await import("./src/shell.ts")).shellCommand(args);
  if (command === "bazel") return withJobSignals(async signal => (await import("./src/bazel.ts")).serveBazel(args, signal));
  if (command === "bench") return bench(args);
  if (command === "service") return (await import("./src/service.ts")).serviceCommand(args);
  if (membershipCommands.some(entry => entry === command)) return (await import("./src/membership.ts")).membershipCommand(command, args);
  throw new UsageError(`Unknown command "${command}". See fabric help all.`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const problem = error instanceof Error ? error.message : String(error);
  if (process.connected && process.send && process.env.FABRIC_SUBMIT_TOKEN) {
    process.send({ token: process.env.FABRIC_SUBMIT_TOKEN, problem }, () => {});
  }
  process.stderr.write(`fabric: ${problem}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
