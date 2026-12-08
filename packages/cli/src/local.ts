import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { sep } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { loadNodeRemote } from "@fabric/client/node";
import { wasmGuestMaximumMiB } from "@fabric/contract/membership";
import { probeNativeJob, runNativeJob } from "@fabric/guest";
import { guestProbe, kernelCpuLimit, parseGuestProbe } from "@fabric/guest/kernel-info";
import { installed, manifestUrl, nativeImageDir as imageDir, nodeBuildDir } from "./build-dir.ts";

const assetBase = pathToFileURL(nodeBuildDir + sep);
const resources = { cpus: availableParallelism(), memoryMiB: 2048 };
/** The guest size a caller asked for. Without one a guest gets every host CPU its backend offers and 2048 MiB. */
export interface GuestSize { cpus?: number; memoryMiB?: number }
const nativeOptions = { assetBase, imageDir, checkoutHints: !installed };
const [shell, [, probeScript]] = guestProbe;
const execCommand = 'exec -- "$@"';

export type Command = readonly [file: string, ...args: string[]];
type WriteOutput = (bytes: Uint8Array) => void;
type Machine = typeof import("@fabric/guest/machine");

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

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
    return { machine, kernel, cpus: Math.min(resources.cpus, kernelCpuLimit(kernel) ?? 1), wasmKernel: digest(image) };
  } catch (error) {
    const action = installed ? "Reinstall @fabric/cli, or set UNKERNEL_BUILD_DIR to a checkout's dist" : "Build the checkout with npm run build";
    throw new Error(`${error instanceof Error ? error.message : String(error)}. ${action}.`, { cause: error });
  }
}

export async function localWasm(command: Command, signal: AbortSignal, stdout: WriteOutput, stderr: WriteOutput, size: GuestSize = {}) {
  const started = performance.now();
  if ((size.memoryMiB ?? 0) > wasmGuestMaximumMiB) {
    throw new Error(`A wasm guest takes at most ${wasmGuestMaximumMiB} MiB and this run asked for ${size.memoryMiB} MiB`);
  }
  const { machine, kernel, cpus: limit, wasmKernel } = await prepareWasm();
  if ((size.cpus ?? 1) > limit) throw new Error(`The wasm guest brings up at most ${limit} CPUs here and this run asked for ${size.cpus}`);
  signal.throwIfAborted();
  const vm = await machine.boot(kernel, { memoryMiB: size.memoryMiB ?? resources.memoryMiB, cpus: size.cpus ?? limit, signal });
  let result, observed, jit, bootMs, execMs, stopMs;
  try {
    const probe = await vm.exec(...guestProbe, { signal });
    if (probe.exitCode !== 0) throw new Error(`Could not read Wasm guest CPU and memory: ${probe.stderr}`);
    observed = parseGuestProbe(probe.stdout);
    const stats = vm.stats().jit;
    jit = stats.enabled && stats.requested;
    const begin = performance.now();
    bootMs = begin - started;
    result = await vm.exec(shell, ["-c", execCommand, "fabric", ...command], { signal, encoding: "buffer" });
    execMs = performance.now() - begin;
    stdout(result.stdout);
    stderr(result.stderr);
  } finally {
    const begin = performance.now();
    await vm.stop();
    stopMs = performance.now() - begin;
  }
  return {
    exitCode: result.exitCode,
    signalNumber: result.signal,
    backend: { kind: "wasm", cost: "emulated", wasmKernel, jit },
    timings: { queuedMs: 0, bootMs, execMs, stopMs },
    observed,
  };
}

type NativeGuestOptions = Omit<NonNullable<Parameters<typeof runNativeJob>[2]>, "assetBase" | "imageDir" | "mounts" | "hosts">;

/**
 * Run one command in a native VM after the guest reports what it observed. The probe's
 * stderr is stripped from both the streamed and the collected output.
 */
export async function nativeGuest(command: Command, { onStderr, ...options }: NativeGuestOptions & { signal: AbortSignal }) {
  const probeChunks: Buffer[] = [];
  let observed: ReturnType<typeof parseGuestProbe> | undefined;
  const result = await runNativeJob(shell, ["-ec", `{ ${probeScript}
printf '\\000'
} >&2
${execCommand}`, "fabric", ...command], {
    ...nativeOptions,
    ...options,
    onStderr(bytes) {
      if (observed !== undefined) {
        onStderr?.(bytes);
        return;
      }
      const delimiter = bytes.indexOf(0);
      if (delimiter === -1) {
        probeChunks.push(bytes);
        return;
      }
      probeChunks.push(bytes.subarray(0, delimiter));
      observed = parseGuestProbe(Buffer.concat(probeChunks).toString("utf8"));
      onStderr?.(bytes.subarray(delimiter + 1));
    },
  });
  if (observed === undefined) throw new Error("The native guest did not report its CPU and memory.");
  const { bootMs, execMs, stopMs } = result.timing;
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    signalNumber: result.signalNumber,
    stdout: result.stdout,
    stderr: result.stderr.subarray(result.stderr.indexOf(0) + 1),
    backend: { kind: result.backend, cost: "native", hypervisor: result.hypervisor, nativeLinuxImage: result.imageDigest },
    timings: { queuedMs: 0, bootMs, execMs, stopMs },
    observed,
  } as const;
}

export function localNative(command: Command, signal: AbortSignal, stdout: WriteOutput, stderr: WriteOutput, size: GuestSize = {}) {
  return nativeGuest(command, { ...resources, ...size, signal, maxOutputBytes: 0, onStdout: stdout, onStderr: stderr });
}
