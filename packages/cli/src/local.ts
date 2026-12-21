import { hash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { GuestNetwork } from "@fabric/contract";
import { wasmCpuStateLimit, wasmCpuStateRefusal, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import type { PeerJobWriter } from "@fabric/contract/peer";
import { guestNetworkOptions } from "@fabric/guest/boot-options";
import { probeNativeJob, runNativeJob } from "@fabric/guest/native-job";
import { guestProbe, kernelCpuLimit, parseGuestProbe } from "@fabric/guest/kernel-info";
import { execPiped } from "@fabric/guest/run";
import { prepareContainerRoot, prepareRoot } from "@fabric/guest/root-image";
import { fabricHome } from "@fabric/provider/provider-identity";
import { errorMessage } from "@fabric/contract/wire";
import { installed, manifestUrl, nativeOptions, nodeAssetBase as assetBase } from "./build-dir.ts";
import { containerExporter } from "./container-image.ts";
import type { ContainerImage } from "./container-image.ts";

const resources = { cpus: availableParallelism(), memoryMiB: 2048 };
/** The guest size a caller asked for. Without one a guest gets every host CPU its backend offers and 2048 MiB. */
export interface GuestSize { cpus?: number; memoryMiB?: number }
const [shell] = guestProbe;
const execCommand = 'exec -- "$@"';

export type Command = readonly [file: string, ...args: string[]];
type WriteOutput = (bytes: Uint8Array) => void | Promise<void>;

/** One guest run, as `fabric run` describes it. */
export interface GuestRequest {
  command: Command;
  size: GuestSize;
  network?: GuestNetwork;
  /** An uncompressed root filesystem tar. Only a native VM starts from one. */
  root?: string;
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  /** How long the command may run. A local native VM allows one hour when this is absent. */
  timeoutMs?: number;
}

/** Where a local run's output goes, and what cancels it. `report` takes lines about the run itself. */
export interface GuestIo {
  signal: AbortSignal;
  stdout: WriteOutput;
  stderr: WriteOutput;
  onStdin?: (writer: PeerJobWriter) => void;
  onDispatch?: () => void;
  onMissingCommand?: () => void;
  report: (line: string) => void;
  /** Takes the job's JSON receipt when the caller passed --report-fd. */
  receipt?: (receipt: unknown) => void;
}
type Machine = typeof import("@fabric/guest/machine");

export function checkNative() {
  return probeNativeJob(nativeOptions);
}

/** The Wasm guest needs WebAssembly JSPI, which Node.js enables by default from 24.20. */
export function jspiUnavailable(wasm: object = WebAssembly, version = process.version) {
  return typeof Reflect.get(wasm, "Suspending") === "function" && typeof Reflect.get(wasm, "promising") === "function"
    ? undefined
    : `Node.js ${version} lacks WebAssembly JSPI, which the Wasm guest needs. Use Node.js 24.20 or newer.`;
}

export async function prepareWasm() {
  const jspi = jspiUnavailable();
  if (jspi) throw new Error(jspi);
  try {
    const { loadNodeRemote } = await import(/* webpackIgnore: true */ "@fabric/client/node");
    const manifest = manifestUrl();
    await access(manifest);
    const [baseBytes, machine] = await Promise.all([
      readFile(new URL("unkernel.wasm", assetBase)),
      loadNodeRemote<Machine>(manifest, "machine"),
    ]);
    if (typeof machine?.boot !== "function") throw new Error("The Node Federation build has no machine boot capability.");
    let image: Uint8Array<ArrayBuffer> = baseBytes;
    let kernel = new WebAssembly.Module(image);
    if (resources.cpus > 1 && WebAssembly.Module.customSections(kernel, "unkernel.kernel.smp.kwpatch").length) {
      image = gunzipSync(await readFile(new URL("unkernel-smp.wasm.gz", assetBase)));
      kernel = new WebAssembly.Module(image);
    }
    return { machine, kernel, cpus: Math.min(resources.cpus, kernelCpuLimit(kernel) ?? 1), wasmKernel: hash("sha256", image) };
  } catch (error) {
    const action = installed ? "Reinstall @fabric/cli, or set UNKERNEL_BUILD_DIR to a checkout's dist" : "Build the checkout with npm run build";
    throw new Error(`${errorMessage(error)}. ${action}.`, { cause: error });
  }
}

export async function localWasm({ command, size, cwd, env, user, timeoutMs, network }: GuestRequest,
  { signal: cancelled, stdout, stderr, onStdin, onDispatch }: GuestIo, project?: string,
  readOnly: readonly { host: string; guest: string }[] = []) {
  const started = performance.now();
  const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const signal = timeout ? AbortSignal.any([cancelled, timeout]) : cancelled;
  if ((size.memoryMiB ?? 0) > wasmGuestMaximumMiB) {
    throw new Error(`A wasm guest takes at most ${wasmGuestMaximumMiB} MiB and this run asked for ${size.memoryMiB} MiB`);
  }
  const { machine, kernel, cpus: limit, wasmKernel } = await prepareWasm();
  if ((size.cpus ?? 1) > limit) throw new Error(`The wasm guest brings up at most ${limit} CPUs here and this run asked for ${size.cpus}`);
  const memoryMiB = size.memoryMiB ?? resources.memoryMiB;
  const cpus = size.cpus ?? Math.min(limit, wasmCpuStateLimit(memoryMiB));
  const stateRefusal = wasmCpuStateRefusal(cpus || 1, memoryMiB);
  if (stateRefusal) throw new Error(stateRefusal);
  signal.throwIfAborted();
  let vm: Awaited<ReturnType<Machine["boot"]>> | undefined;
  let result, observed, jit, bootMs, execMs, startupMs;
  let stopMs = 0;
  try {
    vm = await machine.boot({ kernel, memoryMiB, cpus, signal, ...guestNetworkOptions(network) });
    if (project || readOnly.length) {
      const { nodeFs } = await import("@fabric/guest/filesystem");
      if (project) await vm.mount("/workspace", nodeFs(project));
      for (const { host, guest } of readOnly) await vm.mount(guest, nodeFs(host), { readOnly: true });
    }
    const probe = await vm.exec(...guestProbe, { signal });
    if (probe.exitCode !== 0) throw new Error(`Could not read Wasm guest CPU and memory: ${probe.stderr}`);
    observed = parseGuestProbe(probe.stdout);
    const stats = vm.stats().jit;
    jit = stats.enabled && stats.requested;
    const begin = performance.now();
    bootMs = begin - started;
    startupMs = process.uptime() * 1000;
    const options = { signal, ...(cwd !== undefined && { cwd }), ...(env !== undefined && { env }), ...(user !== undefined && { user }) };
    const args = ["-c", execCommand, "fabric", ...command];
    signal.throwIfAborted();
    onDispatch?.();
    result = await execPiped(vm, shell, args, { ...options, onStdin,
      onOutput: (stream, bytes) => (stream === "stdout" ? stdout : stderr)(bytes) });
    signal.throwIfAborted();
    execMs = performance.now() - begin;
  } catch (error) {
    // Guest boot and exec can report a generic abort when their signal carries the cause.
    signal.throwIfAborted();
    throw error;
  } finally {
    if (vm) {
      const begin = performance.now();
      await vm.stop();
      stopMs = performance.now() - begin;
    }
  }
  return {
    exitCode: result.exitCode,
    signalNumber: result.signal,
    backend: { kind: "wasm", cost: "emulated", wasmKernel, jit },
    timings: { queuedMs: 0, bootMs, execMs, stopMs, startupMs },
    observed,
  };
}

type NativeGuestOptions = Omit<NonNullable<Parameters<typeof runNativeJob>[2]>, "assetBase" | "imageDir" | "hosts" | "workDiskDir">;

const workDiskDirectory = () => join(fabricHome(), "work-disks");

/** Run one command in a native VM. The guest's agent reports what it observed of its own size. */
export async function nativeGuest([file, ...args]: Command, options: NativeGuestOptions & { signal: AbortSignal }) {
  const result = await runNativeJob(file, args, { ...nativeOptions, workDiskDir: workDiskDirectory(), ...options });
  const { bootMs, execMs, stopMs } = result.timing;
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    signalNumber: result.signalNumber,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: { stdout: result.stdoutTruncated, stderr: result.stderrTruncated },
    backend: { kind: result.backend, cost: "native", hypervisor: result.hypervisor, nativeLinuxImage: result.imageDigest },
    timings: { queuedMs: 0, bootMs, execMs, stopMs },
    observed: result.observed,
    usage: result.receipt,
  } as const;
}

/** A real build or test suite outlasts the 60 s a native job gets by default. */
const localNativeTimeoutMs = 3_600_000;

export async function localNative({ command, size, root, cwd, env, user, network, timeoutMs = localNativeTimeoutMs }: GuestRequest,
  { signal, stdout, stderr, report, onStdin, onDispatch }: GuestIo, mounts?: NativeGuestOptions["mounts"], image?: ContainerImage) {
  await using roots = new AsyncDisposableStack();
  let prepared;
  if (root !== undefined || image !== undefined) {
    const options = { ...nativeOptions, cacheDir: join(fabricHome(), "roots"), workDiskDir: workDiskDirectory(), signal,
      onBuild: () => report(`fabric: building a root image from ${image?.reference ?? root}. Later runs reuse it.`) };
    prepared = roots.use(image
      ? await prepareContainerRoot(image.identity, image.platform, image.reference, containerExporter(image, signal), options)
      : await prepareRoot(root!, options));
    if (prepared.cache === "miss") report(`fabric: built the root image in ${(prepared.buildMs / 1000).toFixed(1)} s.`);
  }
  let startupMs: number | undefined;
  let commandStarted = false;
  const { usage, ...guest } = await nativeGuest(command, { ...resources, ...size, signal, timeoutMs, maxOutputBytes: 0, onStdout: stdout, onStderr: stderr,
    ...(network !== undefined && { network }),
    onEvent: event => {
      if (event.type === "exec") onDispatch?.();
      if (event.type !== "started") return;
      startupMs = process.uptime() * 1000;
      commandStarted = typeof event.pid === "number";
    },
    ...(onStdin && { onStdin }),
    ...(mounts?.length && { mounts }),
    ...(cwd !== undefined && { cwd }), ...(env !== undefined && { env }), ...(user !== undefined && { user }),
    ...(prepared && { root: prepared }) });
  const { userMs, systemMs, maxRssKiB } = usage;
  const result = { ...guest, commandStarted, timings: { ...guest.timings, ...(startupMs !== undefined && { startupMs }) },
    usage: commandStarted ? { cpuMs: userMs + systemMs, ...(maxRssKiB !== undefined && { maxRssKiB }) } : undefined };
  if (!prepared) return result;
  const { sha256, cache } = prepared;
  return { ...result, root: prepared.cache === "miss" ? { sha256, cache, buildMs: prepared.buildMs } : { sha256, cache } };
}
