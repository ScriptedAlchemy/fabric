import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { hostname } from "node:os";
import type { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { guestArchitecture, guestPlatform, parseGuestPlatform, parseReceipt } from "@fabric/contract";
import type { GuestArchitecture } from "@fabric/contract";
import { wasmGuestMaximumMiB } from "@fabric/contract/membership";
import type { PeerJobWriter } from "@fabric/contract/peer";
import { FabricUnavailableError } from "@fabric/guest/errors";
import { RootArchiveError } from "@fabric/guest/root-image";
import { WorkDiskRefused, WorkDiskUnsupported } from "@fabric/guest/work-disk";
import type { GuestRequest } from "./local.ts";
import { parseMountArgument, processMountRefusal } from "./mount-argument.ts";
import { duration, reportDescriptor, UsageError } from "./usage.ts";
import { writeOutput } from "./output.ts";

export const guestOptions = {
  mount: { type: "string", multiple: true },
  deadline: { type: "string" },
  cpus: { type: "string" },
  "memory-mib": { type: "string" },
  root: { type: "string" },
  image: { type: "string" },
  platform: { type: "string" },
  cwd: { type: "string" },
  env: { type: "string", multiple: true },
} as const;

function parseRunArgs(args: string[]) {
  const delimiter = args.indexOf("--");
  let flags;
  try {
    flags = parseArgs({
      args: delimiter === -1 ? args : args.slice(0, delimiter),
      options: {
        ...guestOptions,
        preset: { type: "string", default: "local" },
        "report-fd": { type: "string" },
        user: { type: "string" },
        timeout: { type: "string" },
        stdin: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (flags.help) return { help: true } as const;
  const preset = flags.preset;
  if (preset !== "local" && preset !== "portable" && preset !== "fleet") throw new UsageError(`Unknown preset "${preset}". Use local, portable, or fleet.`);
  return { help: false, preset, stdin: flags.stdin, reportFd: reportDescriptor(flags["report-fd"]) ?? 2,
    ...parseGuestArguments(flags, preset, delimiter === -1 ? [] : args.slice(delimiter + 1)) } as const;
}

type GuestFlags = { [K in keyof typeof guestOptions]?: typeof guestOptions[K] extends { multiple: true } ? string[] : string }
  & { user?: string; timeout?: string };
export type RequestedGuest = Omit<GuestRequest, "command"> & { command?: GuestRequest["command"] };

export function parseGuestArguments(flags: GuestFlags, preset: "local" | "portable" | "fleet", [file, ...argv]: string[]) {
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
    throw new UsageError("A live local directory mount needs --preset local. Fleet jobs mount Fabric exports by name.");
  }
  const { root, image, cwd, user } = flags;
  if (image !== undefined && (!image || /[\s\0]/.test(image))) throw new UsageError("--image needs a Docker image reference.");
  if (root !== undefined && image !== undefined) throw new UsageError("Choose either --image or --root.");
  if (root !== undefined || image !== undefined) {
    if (preset === "portable") throw new UsageError(`The portable preset runs a wasm guest, which cannot start from ${image === undefined ? "a root archive" : "a Docker image"}. Use the local or fleet preset.`);
  }
  let architecture: GuestArchitecture | undefined;
  if (flags.platform !== undefined) {
    if (root === undefined && image === undefined) throw new UsageError("--platform selects the platform of an --image or --root.");
    const parsed = parseGuestPlatform(flags.platform);
    if (!parsed.ok) throw new UsageError("--platform needs linux/ARCH, such as linux/arm64 or linux/amd64.");
    architecture = parsed.value;
    if (preset === "local" && architecture !== hostArchitecture) {
      throw new UsageError(`A local native VM runs ${guestPlatform(hostArchitecture)} guests. Use --preset fleet for ${flags.platform}.`);
    }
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
  if (!file && (image === undefined || file === "")) throw new UsageError("Pass a Linux command after --.");
  const request: RequestedGuest = {
    ...(file && { command: [file, ...argv] }), size, ...(root !== undefined && { root }), ...(cwd !== undefined && { cwd }),
    ...(env && { env: Object.fromEntries(env) }), ...(user !== undefined && { user }),
    ...(flags.timeout !== undefined && { timeoutMs: duration("timeout", flags.timeout) }) };
  return { request, image, architecture, localMounts, mounts, deadlineMs };
}

/** The instruction set of this host, which is the only one its native VM runs. */
export const hostArchitecture = guestArchitecture(process.arch);

/** Apply a Docker image's defaults, for the platform the guest will run, to the request. */
export async function resolveGuestRequest(requested: RequestedGuest, source: { reference: string; platform: `linux/${string}` } | undefined,
  signal: AbortSignal) {
  const container = source === undefined ? undefined : await import("./container-image.ts");
  const image = container && await container.inspectContainerImage(source!.reference, source!.platform, signal);
  const command = requested.command ?? image?.command;
  if (!command) throw new UsageError(`Image ${source?.reference} has no default command. Pass a Linux command after --.`);
  const request: GuestRequest = { ...requested, command };
  if (image) {
    if (!requested.cwd && image.cwd) request.cwd = image.cwd;
    request.env = { ...image.env, ...requested.env };
    const user = await container!.imageUser(image, requested.user ?? image.user, signal);
    if (user !== undefined) request.user = user;
  }
  return { request, image, container };
}

export async function run(args: string[], cancelled: AbortSignal, help: () => void) {
  const options = parseRunArgs(args);
  if (options.help) {
    help();
    return 0;
  }
  const { request: requested, image: reference, architecture, preset, localMounts, reportFd, mounts, deadlineMs } = options;
  const stdioError = new AbortController();
  const signal = AbortSignal.any([cancelled, stdioError.signal]);
  let reading = false;
  async function feed(writer: PeerJobWriter) {
    for await (const bytes of process.stdin) await writer.write(bytes);
    await writer.end();
  }
  const onStdin = options.stdin ? (writer: PeerJobWriter) => {
    reading = true;
    void feed(writer).catch(error => {
      if (!(error instanceof Error) || error.name !== "JobStdinClosed") stdioError.abort(error);
    });
  } : undefined;
  let stderrEndsMidLine = false;
  const write = async (stream: Writable, chunk: Uint8Array) => {
    try {
      await writeOutput(stream, chunk, signal);
    } catch (error) {
      stdioError.abort(error);
      throw error;
    }
  };
  const stdout = (chunk: Uint8Array) => write(process.stdout, chunk);
  const stderr = (chunk: Uint8Array) => {
    if (!chunk.length) return;
    stderrEndsMidLine = chunk.at(-1) !== 10;
    return write(process.stderr, chunk);
  };
  const report = (line: string) => {
    if (reportFd === 2) {
      process.stderr.write(`${stderrEndsMidLine ? "\n" : ""}${line}\n`);
      stderrEndsMidLine = false;
    } else writeSync(reportFd, line + "\n");
  };

  const io = { signal, stdout, stderr, report, ...(onStdin && { onStdin }) };

  try {
    const { id } = preset === "fleet" ? { id: undefined } : await (await import("@fabric/provider/provider-identity")).providerIdentity().catch(error => {
      throw new Error(`Could not initialize Fabric provider identity. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
    signal.throwIfAborted();
    if (preset === "fleet") {
      const { runFleet } = await import("./fleet.ts");
      return await runFleet(requested, reference, architecture, io, { mounts, deadlineMs });
    }
    const { request, image } = await resolveGuestRequest(requested,
      reference === undefined ? undefined : { reference, platform: guestPlatform(hostArchitecture) }, signal);
    const imageReceipt = image && { reference: image.reference, identity: image.identity, platform: image.platform };
    const { localNative, localWasm } = await import("./local.ts");
    let native: Awaited<ReturnType<typeof localNative>> | undefined;
    if (preset === "local") {
      try {
        native = await localNative(request, io, localMounts, image);
      } catch (error) {
        if ((error instanceof WorkDiskRefused || error instanceof WorkDiskUnsupported) && request.root === undefined && !image && !localMounts.length) {
          throw new Error(`${error.message} Pass --preset portable to run in the Wasm guest instead.`, { cause: error });
        }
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
      transfers: [],
      decided: { provider: "pinned", backend: preset === "portable" ? "pinned" : "provider-rule" },
      ...(native && "root" in native && { root: { ...native.root, ...(imageReceipt && { image: imageReceipt }) } }),
    });
    if (!receipt.ok) throw new Error(`Invalid local guest receipt at ${receipt.error.path}. ${receipt.error.message}`);
    report(`fabric: receipt ${JSON.stringify(receipt.value)}`);
    return exitCode;
  } catch (error) {
    cancelled.throwIfAborted();
    error = stdioError.signal.reason ?? error;
    if (error instanceof Error && error.name === "TimeoutError" && requested.timeoutMs !== undefined) {
      report(`fabric: The command exceeded its ${durationText(requested.timeoutMs)} timeout. Pass --timeout to allow longer.`);
    } else if (error instanceof Error && error.name === "TimeoutError") {
      report("fabric: The command ran for an hour, the limit for a local native VM run. Pass --timeout to allow longer.");
    } else report(`fabric: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof RootArchiveError || error instanceof UsageError ? 2 : 1;
  } finally {
    if (reading) process.stdin.destroy();
  }
}

function durationText(ms: number) {
  for (const [unit, size] of [["h", 3_600_000], ["m", 60_000], ["s", 1000]] as const) if (ms % size === 0) return `${ms / size}${unit}`;
  return `${ms}ms`;
}
