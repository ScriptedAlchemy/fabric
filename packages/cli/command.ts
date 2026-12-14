import { membershipCommands, membershipUsage, serviceNotes, serviceUsage, shareUsage, shellUsage,
  speedBenchUsage, UsageError, workspaceBenchUsage } from "./src/usage.ts";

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

const synopsis = `Usage
  fabric run [--preset local|portable|fleet] [--stdin] [--cpus N] [--memory-mib N] [--image REF | --root ARCHIVE.tar] [--platform linux/ARCH] [--cwd PATH] [--env KEY=VALUE] [--user USER] [--timeout DURATION] [--mount SOURCE:/guest/path[:ro|rw]] [--deadline DURATION] [--report-fd FD] [-- COMMAND [ARG ...]]
  fabric span [--provider NAME]... [--origin NAME] [--cpus N] [--memory-mib N] [--backend wasm|native-vm] [--image REF | --root ARCHIVE.tar] [--platform linux/ARCH] [--mount EXPORT[@SNAPSHOT]:/guest/path[:ro|rw]]... [--cwd PATH] [--env KEY=VALUE]... [--stdin] [--record FILE] [--deadline DURATION] -- COMMAND [ARG ...]
  fabric batch FILE [--deadline DURATION] [--json]
  fabric groups PLAN.json --image REF --out NEW_DIR [--workspace DIR [--incremental]] [--deadline DURATION] [--json]
  fabric doctor
  fabric open [--build-dir DIR] [--no-browser]
  ${shareUsage}
  fabric unshare NAME
${benchUsage}
${shellUsage}
${membershipUsage}
${serviceUsage}
  fabric --help`;

const notes = `local prefers a native VM and reports when it falls back to Wasm.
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
--deadline sets how long a fleet run or batch waits for a provider with room, 60s by default.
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
Run reports go to stderr by default. Use --report-fd with an open writable descriptor
of 3 or higher to get separate workload stdout, workload stderr, and reports.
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
`;

// A note paragraph starts at a line naming its topic and runs until the next topic starts.
// A note line also concerns any other command it names.
const noteTopics: [prefix: string, command: string][] = [
  ["local prefers ", "run"], ["fabric span ", "span"], ["Batch files ", "batch"], ["fabric groups ", "groups"], ["Run reports ", "run"],
  ["fabric open ", "open"], ["fabric share ", "share"], ["fabric bench ", "bench"],
  ["fabric service ", "service"],
];

function commandUsage(command: string) {
  const lines = synopsis.split("\n").filter(line => line === `  fabric ${command}` || line.startsWith(`  fabric ${command} `));
  let topic: string | undefined;
  const notesFor = notes.split("\n").filter(line => {
    topic = noteTopics.find(([prefix]) => line.startsWith(prefix))?.[1] ?? topic;
    return line && (topic === command || new RegExp(`\\bfabric ${command}\\b`).test(line));
  });
  return `Usage\n${lines.join("\n")}\n${notesFor.length ? `\n${notesFor.join("\n")}\n` : ""}`;
}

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
  const [{ checkNative, prepareWasm }, { installed, location, nativeImageArch, nodeAssetBase }] =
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
  if (installed && !native.value.available) {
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
    process.stdout.write(`Run your first Linux guest
  fabric doctor
  fabric run --preset portable -- uname -sm

${synopsis}

Use fabric COMMAND --help for command details.
`);
    return 0;
  }
  const commands = ["run", "span", "batch", "groups", "doctor", "open", "share", "unshare", "shell", "bench", "service", ...membershipCommands];
  if (command === "help") {
    const [topic] = args;
    if (!topic || args.length !== 1 || !commands.includes(topic)) throw new UsageError("Use fabric help COMMAND. See fabric --help for the command list.");
    process.stdout.write(commandUsage(topic));
    return 0;
  }
  if (commands.includes(command) && helpRequested(args)) {
    process.stdout.write(commandUsage(command));
    return 0;
  }
  if (command === "run") return withJobSignals(async signal => (await import("./src/run.ts")).run(args, signal, () => { process.stdout.write(commandUsage("run")); }));
  if (command === "span") return (await import("./src/span.ts")).spanCommand(args, () => { process.stdout.write(commandUsage("span")); }).catch(usageFromArguments);
  if (command === "batch") return withJobSignals(async signal => (await import("./src/fleet.ts")).batchCommand(args, signal).catch(usageFromArguments));
  if (command === "groups") return withJobSignals(async signal => (await import("./src/groups.ts")).groupsCommand(args, signal).catch(usageFromArguments));
  if (command === "doctor") {
    if (args.length) throw new UsageError("fabric doctor takes no arguments.");
    return doctor();
  }
  if (command === "open") {
    await (await import("./src/open.ts")).openCommand(args);
    return 0;
  }
  if (command === "share") return (await import("./src/share.ts")).shareCommand(args);
  if (command === "unshare") return (await import("./src/share.ts")).unshareCommand(args);
  if (command === "shell") return (await import("./src/shell.ts")).shellCommand(args);
  if (command === "bench") return bench(args);
  if (command === "service") return (await import("./src/service.ts")).serviceCommand(args);
  if (membershipCommands.some(entry => entry === command)) return (await import("./src/membership.ts")).membershipCommand(command, args);
  throw new UsageError(`Unknown command "${command}". See fabric --help.`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`fabric: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
