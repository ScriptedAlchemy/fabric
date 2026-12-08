#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { fstatSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { browserBenchmarkCommand } from "@fabric/bench/browser";
import { runBenchCommand } from "@fabric/bench/cli";
import { runMountCommand } from "@fabric/bench/mount";
import { parseReceipt } from "@fabric/contract";
import { wasmGuestMaximumMiB } from "@fabric/contract/membership";
import { FabricUnavailableError } from "@fabric/guest";
import { hostPageSize } from "@fabric/guest/native-image";
import { rootRdmaHelper } from "@fabric/guest/rdma";
import { RootArchiveError } from "@fabric/guest/root-image";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { mountAcrossCommand } from "./bench-mount.ts";
import { fleetBenchCommand } from "./bench-fleet.ts";
import { benchLocations, buildDir, installed, location, nativeImageArch, nodeAssetBase, resultsDir } from "./build-dir.ts";
import { imageUser, inspectContainerImage, withImageArchive } from "./container-image.ts";
import { batchCommand, duration, runFleet } from "./fleet.ts";
import { checkNative, localNative, localWasm, prepareWasm } from "./local.ts";
import type { GuestRequest } from "./local.ts";
import { membershipCommand, membershipCommands, membershipUsage } from "./membership.ts";
import { serviceCommand, serviceNotes, serviceUsage } from "./service.ts";
import { openCommand, startBrowserUi } from "./open.ts";
import { parseMountArgument, processMountRefusal, shareCommand, shareUsage, unshareCommand } from "./share.ts";
import { shellCommand, shellUsage } from "./shell.ts";
import { UsageError } from "./usage.ts";
import { workspaceBenchmarkCommand, workspaceBenchUsage } from "./workspace-bench.ts";

const benchFlags = "[--rounds N] [--out DIR] [--json]";
const benchUsage = `  fabric bench local|portable ${benchFlags}
  fabric bench browser [--build-dir DIR] ${benchFlags}
  fabric bench mount [--dist DIR] ${benchFlags}
  fabric bench mount --across [--local-providers N] ${benchFlags}
  fabric bench fleet [--local-providers N] [--backend wasm|native-vm] ${benchFlags}
  ${workspaceBenchUsage}`;
const benchHelp = `fabric bench local runs the native and Wasm arms on this host.
fabric bench portable runs the Wasm arm only.
fabric bench browser and fabric bench mount write a schema-2 record.
fabric bench mount --across compares guest-here with guest-elsewhere.
--local-providers 2 runs that comparison on two providers on this machine and labels the record local-socket.
fabric bench fleet compares one provider with all enrolled providers on 24 digest-checked jobs.
Its jobs request Wasm guests; --backend native-vm requests native VMs and needs every provider to offer one.
An installed CLI runs portable, fleet, and the Wasm arm of local. The local native arm needs
a Linux image and, on macOS, a separately built helper.
Browser and local mount find the checkout build or installed remote automatically.
Browser also needs Chromium. Use --build-dir or --dist to select another build.
Use the checkout CLI for mount --across. Workspace --local-providers needs checkout fixtures.
Workspace --workspace works from an installed CLI when each provider serves a checkout
with the benchmark fixtures and dependencies.
fabric bench exits 0 when every arm passed, 1 when a run failed, 2 on a usage error,
and 3 when an arm was skipped. The report says why an arm was skipped.`;

const synopsis = `Usage
  fabric run [--preset local|portable|fleet] [--cpus N] [--memory-mib N] [--image REF | --root ARCHIVE.tar] [--cwd PATH] [--env KEY=VALUE] [--user USER] [--timeout DURATION] [--mount SOURCE:/guest/path[:ro|rw]] [--deadline DURATION] [--report-fd FD] [-- COMMAND [ARG ...]]
  fabric batch FILE [--deadline DURATION] [--json]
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
--root starts the guest in the root filesystem of an uncompressed tar, such as docker export writes.
The first local run of an archive builds a read-only image from it under FABRIC_HOME/roots, and later runs
reuse the image, so a run unpacks nothing. What the guest writes stays in its RAM and is gone when it stops.
--root needs a native VM in the local or fleet preset. Fleet runs stream the archive to the
selected provider on first use and reuse its image by SHA-256.
--cwd, --env and --user set the command's working directory, environment and user. Repeat --env to set
several variables. With --root, the user is looked up in the root's /etc/passwd and HOME comes from that entry.
--timeout stops the command after a duration in ms, s, m or h. Without it a local native VM run is
stopped after one hour.
--deadline sets how long a fleet run or batch waits for a provider with room, 60s by default.
Batch files accept guest shell commands or JSON objects, one job per line.
In input order, each job's status line is followed by its output, each line prefixed with the job number, provider and stream. --json emits job records and a summary as JSON Lines.
Run reports go to stderr by default. Use --report-fd with an open writable descriptor
of 3 or higher to get separate workload stdout, workload stderr, and reports.
fabric open serves the browser guest on loopback. When this machine runs a provider, the page also lists
the providers and sends commands to the fleet or to a workspace owner.
Pass --no-browser to print the URL and leave the server running.
fabric share exports DIR from the running provider on this machine until interrupted or fabric unshare.
This provider always receives grants for its own exports. --allow adds a recipient provider. Repeat it to add several.
--allow-all-members issues grants to any member, including members that join later. Membership does not grant file access.
fleet places a job with --mount only on a provider that receives grants for every export it mounts.
--mode is rw unless set to ro. --ttl limits each job grant. The default is 10m, and the maximum is 24h.
${benchHelp}
${serviceNotes}
`;

// A note paragraph starts at a line naming its topic and runs until the next topic starts.
// A note line also concerns any other command it names.
const noteTopics: [prefix: string, command: string][] = [
  ["local prefers ", "run"], ["Batch files ", "batch"], ["Run reports ", "run"],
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

function parseRunArgs(args: string[]) {
  const delimiter = args.indexOf("--");
  let flags;
  try {
    flags = parseArgs({
      args: delimiter === -1 ? args : args.slice(0, delimiter),
      options: {
        preset: { type: "string", default: "local" },
        mount: { type: "string", multiple: true },
        "report-fd": { type: "string" },
        deadline: { type: "string" },
        cpus: { type: "string" },
        "memory-mib": { type: "string" },
        root: { type: "string" },
        image: { type: "string" },
        cwd: { type: "string" },
        env: { type: "string", multiple: true },
        user: { type: "string" },
        timeout: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (flags.help) return { help: true } as const;
  const preset = flags.preset;
  if (preset !== "local" && preset !== "portable" && preset !== "fleet") throw new UsageError(`Unknown preset "${preset}". Use local, portable, or fleet.`);
  const mounts = [];
  const localMounts = [];
  for (const argument of flags.mount ?? []) {
    const separator = argument.indexOf(":");
    const source = separator < 0 ? argument : argument.slice(0, separator);
    if (source.includes("/") || source === "." || source === "..") {
      const parts = /^([^:]+):(\/[^:]+)(?::(ro|rw))?$/.exec(argument);
      if (!parts || parts[1]!.includes("\0") || parts[2]!.includes("\0") ||
          parts[2]!.slice(1).split("/").some(part => !part || part === "." || part === "..")) {
        throw new UsageError("Use --mount ./directory:/guest/path[:ro|rw] for a live local directory.");
      }
      localMounts.push({ host: parts[1]!, guest: parts[2]!, readOnly: parts[3] === "ro" });
    } else {
      try { mounts.push(parseMountArgument(argument)); }
      catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
    }
  }
  if (localMounts.length && preset !== "local") {
    throw new UsageError("A live local directory mount needs --preset local. For a fleet native VM, include the files in --image or --root. For a fleet Wasm job, mount a Fabric export by name.");
  }
  const { root, image, cwd, user } = flags;
  if (image !== undefined && (!image || /[\s\0]/.test(image))) throw new UsageError("--image needs a Docker image reference.");
  if (root !== undefined && image !== undefined) throw new UsageError("Choose either --image or --root.");
  if (root !== undefined || image !== undefined) {
    if (mounts.length) {
      if (root !== undefined) throw new UsageError("--root and --mount cannot be combined. A root runs in a native-vm guest, which mounts no Fabric export. Put the files in the root archive.");
      throw new UsageError("--image and a Fabric export mount cannot be combined. Use a directory path with --preset local or include the files in the image.");
    }
    if (preset === "portable") throw new UsageError(`The portable preset runs a wasm guest, which cannot start from ${image === undefined ? "a root archive" : "a Docker image"}. Use the local or fleet preset.`);
  }
  if (mounts.length && preset !== "fleet") throw new UsageError(processMountRefusal);
  if (flags.deadline !== undefined && preset !== "fleet") throw new UsageError("--deadline applies only to --preset fleet.");
  const deadlineMs = flags.deadline === undefined ? 60_000 : duration("deadline", flags.deadline);
  if (cwd !== undefined && !cwd.startsWith("/")) throw new UsageError("--cwd needs an absolute path in the guest.");
  if (user === "") throw new UsageError("--user needs a user name or a numeric uid.");
  const env = flags.env?.map(entry => {
    const equals = entry.indexOf("=");
    if (equals < 1) throw new UsageError("--env needs KEY=VALUE.");
    return [entry.slice(0, equals), entry.slice(equals + 1)] as const;
  });
  const size: GuestRequest["size"] = {};
  for (const [flag, key, minimum] of [["cpus", "cpus", 1], ["memory-mib", "memoryMiB", 64]] as const) {
    const value = flags[flag];
    if (value === undefined) continue;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) {
      throw new UsageError(`--${flag} needs a whole number of at least ${minimum}.`);
    }
    size[key] = Number(value);
  }
  if (preset === "portable" && (size.memoryMiB ?? 0) > wasmGuestMaximumMiB) {
    throw new UsageError(`The portable preset runs a wasm guest, which takes at most ${wasmGuestMaximumMiB} MiB. Use the local or fleet preset for a larger guest.`);
  }
  const [file, ...argv] = delimiter === -1 ? [] : args.slice(delimiter + 1);
  if (!file && (image === undefined || file === "")) throw new UsageError("Pass a Linux command after --.");
  const reportFd = flags["report-fd"] === undefined ? 2 : Number(flags["report-fd"]);
  if (flags["report-fd"] !== undefined) {
    if (!/^\d+$/.test(flags["report-fd"]) || !Number.isSafeInteger(reportFd) ||
        reportFd < 3 || reportFd > 0x7fffffff) throw new UsageError("--report-fd needs an open descriptor of 3 or higher.");
    try {
      fstatSync(reportFd);
    } catch {
      throw new UsageError(`Report descriptor ${reportFd} is not open.`);
    }
    try {
      writeSync(reportFd, new Uint8Array(0));
    } catch {
      throw new UsageError(`Report descriptor ${reportFd} is not writable.`);
    }
  }
  const request: Omit<GuestRequest, "command"> & { command?: GuestRequest["command"] } = {
    ...(file && { command: [file, ...argv] }), size, ...(root !== undefined && { root }), ...(cwd !== undefined && { cwd }),
    ...(env && { env: Object.fromEntries(env) }), ...(user !== undefined && { user }),
    ...(flags.timeout !== undefined && { timeoutMs: duration("timeout", flags.timeout) }) };
  return { help: false, preset, request, image, localMounts, reportFd, mounts, deadlineMs } as const;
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

async function run(args: string[], signal: AbortSignal) {
  const options = parseRunArgs(args);
  if (options.help) {
    process.stdout.write(commandUsage("run"));
    return 0;
  }
  const { request: requested, image: reference, preset, localMounts, reportFd, mounts, deadlineMs } = options;
  let stderrEndsMidLine = false;
  const stdout = (chunk: Uint8Array) => { process.stdout.write(chunk); };
  const stderr = (chunk: Uint8Array) => {
    if (!chunk.length) return;
    stderrEndsMidLine = chunk.at(-1) !== 10;
    process.stderr.write(chunk);
  };
  const report = (line: string) => {
    if (reportFd === 2) {
      process.stderr.write(`${stderrEndsMidLine ? "\n" : ""}${line}\n`);
      stderrEndsMidLine = false;
    } else writeSync(reportFd, line + "\n");
  };

  const io = { signal, stdout, stderr, report };

  try {
    const { id } = preset === "fleet" ? { id: undefined } : await providerIdentity().catch(error => {
      throw new Error(`Could not initialize Fabric provider identity. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
    signal.throwIfAborted();
    const image = reference === undefined ? undefined : await inspectContainerImage(reference, signal);
    const command = requested.command ?? image?.command;
    if (!command) throw new UsageError(`Image ${reference} has no default command. Pass a Linux command after --.`);
    const request: GuestRequest = { ...requested, command };
    if (image) {
      if (!requested.cwd && image.cwd) request.cwd = image.cwd;
      request.env = { ...image.env, ...requested.env };
      const user = await imageUser(image, requested.user ?? image.user, signal);
      if (user !== undefined) request.user = user;
    }
    const imageReceipt = image && { reference: image.reference, identity: image.identity };
    if (preset === "fleet") {
      return image && imageReceipt
        ? await withImageArchive(image, signal, root => runFleet({ ...request, root }, io, { mounts, deadlineMs, image: imageReceipt }))
        : await runFleet(request, io, { mounts, deadlineMs });
    }
    let native: Awaited<ReturnType<typeof localNative>> | undefined;
    if (preset === "local") {
      try {
        native = await localNative(request, io, localMounts, image);
      } catch (error) {
        if (!(error instanceof FabricUnavailableError) || error.capability !== "native-vm") throw error;
        if (request.root !== undefined) throw new Error(`--root needs the native-vm guest, which is unavailable here. ${error.reason}.`, { cause: error });
        if (image || localMounts.length) throw new Error(`${image ? "--image" : "A live local directory mount"} needs the native-vm guest, which is unavailable here. ${error.reason}.`, { cause: error });
        report(`fabric: native-vm unavailable. ${error.reason}. Falling back to wasm (emulated).`);
      }
    }
    const result = native ?? await localWasm(request, io);
    const { observed, timings, backend } = result;
    const exitCode = result.exitCode ?? (result.signalNumber == null ? undefined : 128 + result.signalNumber);
    if (exitCode === undefined) throw new Error("The guest did not report an exit status.");
    const receipt = parseReceipt({
      kind: "guest",
      job: randomUUID(),
      provider: { id, name: hostname() },
      backend,
      placement: { onlineCpus: observed.onlineCpus, cpuList: observed.online, memoryMiB: observed.linuxMemTotalMiB },
      timings,
      decided: { provider: "pinned", backend: preset === "portable" ? "pinned" : "provider-rule" },
      ...(native && "root" in native && { root: { ...native.root, ...(imageReceipt && { image: imageReceipt }) } }),
    });
    if (!receipt.ok) throw new Error(`Invalid local guest receipt at ${receipt.error.path}. ${receipt.error.message}`);
    report(`fabric: receipt ${JSON.stringify(receipt.value)}`);
    return exitCode;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === "TimeoutError" && requested.timeoutMs !== undefined) {
      report(`fabric: The command exceeded its ${durationText(requested.timeoutMs)} timeout. Pass --timeout to allow longer.`);
    } else if (error instanceof Error && error.name === "TimeoutError") {
      report("fabric: The command ran for an hour, the limit for a local native VM run. Pass --timeout to allow longer.");
    } else report(`fabric: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof RootArchiveError || error instanceof UsageError ? 2 : 1;
  }
}

function durationText(ms: number) {
  for (const [unit, size] of [["h", 3_600_000], ["m", 60_000], ["s", 1000]] as const) if (ms % size === 0) return `${ms / size}${unit}`;
  return `${ms}ms`;
}

async function doctor() {
  const [native, wasm] = await Promise.allSettled([checkNative(), prepareWasm()]);
  if (native.status === "rejected") throw native.reason;
  process.stdout.write(`Node.js ${process.version}\n${location}\n`);
  process.stdout.write(wasm.status === "fulfilled"
    ? `wasm (emulated) ready. Kernel SHA-256 ${wasm.value.wasmKernel}\n`
    : `wasm (emulated) unavailable. ${wasm.reason instanceof Error ? wasm.reason.message : String(wasm.reason)}\n`);
  if (native.value.available) {
    const { hypervisor, imageDigest, pageSize } = native.value;
    const pages = pageSize === undefined ? "" : `. Guest pages ${pageSize / 1024} KiB`;
    process.stdout.write(`native-vm (native) ready via ${hypervisor}. Image SHA-256 ${imageDigest}${pages}\n`);
    if (process.env.FABRIC_NATIVE_IMAGE_DIR === undefined && hostPageSize() === 65536 && pageSize !== 65536) {
      process.stdout.write("Using the default image on a 64 KiB-page host. Run scripts/build-native-vm-image.sh arm64-64k to reduce guest page faults.\n");
    }
  } else {
    process.stdout.write(`native-vm (native) unavailable. ${native.value.reason}\n`);
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    const rdma = await rootRdmaHelper(nodeAssetBase);
    process.stdout.write(rdma
      ? `RoCEv2 root transfer ready on ${rdma.interfaces.map(link => link.address).join(", ")}\n`
      : "RoCEv2 root transfer unavailable: the fabric-rdma helper is not built or no RoCEv2 interface is active. Fleet roots travel over pinned TLS.\n");
  }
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
    if (mode === "local" || mode === "portable") return await runBenchCommand(mode, rest, benchLocations);
    if (mode === "browser") return await browserBenchmarkCommand(rest, startBrowserUi, { buildDir, resultsDir });
    if (mode === "mount" && rest.includes("--across")) return await withJobSignals(signal => mountAcrossCommand(rest, signal));
    if (mode === "mount") return await runMountCommand(rest, { buildDir, resultsDir });
    if (mode === "fleet") return await withJobSignals(signal => fleetBenchCommand(rest, signal));
    if (mode === "workspace") return await workspaceBenchmarkCommand(rest);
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
  const commands = ["run", "batch", "doctor", "open", "share", "unshare", "shell", "bench", "service", ...membershipCommands];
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
  if (command === "run") return withJobSignals(signal => run(args, signal));
  if (command === "batch") return withJobSignals(signal => batchCommand(args, signal).catch(usageFromArguments));
  if (command === "doctor") {
    if (args.length) throw new UsageError("fabric doctor takes no arguments.");
    return doctor();
  }
  if (command === "open") {
    await openCommand(args);
    return 0;
  }
  if (command === "share") return shareCommand(args);
  if (command === "unshare") return unshareCommand(args);
  if (command === "shell") return shellCommand(args);
  if (command === "bench") return bench(args);
  if (command === "service") return serviceCommand(args);
  if (membershipCommands.some(entry => entry === command)) return membershipCommand(command, args);
  throw new UsageError(`Unknown command "${command}". See fabric --help.`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`fabric: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
