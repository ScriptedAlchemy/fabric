import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { loadNodeRemote } from "@fabric/client/node";
import { probeNativeJob, runNativeJob } from "@fabric/guest";
import { guestProbe, kernelCpuLimit, parseGuestProbe } from "@fabric/guest/kernel-info";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const assetBase = pathToFileURL(resolve(root, process.env.UNKERNEL_BUILD_DIR ?? "dist", "node") + sep);
const arch = process.arch === "x64" ? "x86_64" : process.arch;
const imageDir = resolve(root, process.env.FABRIC_NATIVE_IMAGE_DIR ?? `build/native-vm/${arch}`);
const resources = { cpus: availableParallelism(), memoryMiB: 2048 };
const nativeOptions = { assetBase, imageDir };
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

export async function prepareWasm() {
  try {
    const manifest = new URL("mf-manifest.json", assetBase);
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
    throw new Error(`${error instanceof Error ? error.message : String(error)}. Build the checkout with npm run build.`, { cause: error });
  }
}

export async function localWasm(command: Command, signal: AbortSignal, stdout: WriteOutput, stderr: WriteOutput) {
  const started = performance.now();
  const { machine, kernel, cpus, wasmKernel } = await prepareWasm();
  signal.throwIfAborted();
  const vm = await machine.boot(kernel, { ...resources, cpus, signal });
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

export async function localNative(command: Command, signal: AbortSignal, stdout: WriteOutput, stderr: WriteOutput) {
  const probeChunks: Buffer[] = [];
  let observed: ReturnType<typeof parseGuestProbe> | undefined;
  const result = await runNativeJob(shell, ["-ec", `{ ${probeScript}
printf '\\000'
} >&2
${execCommand}`, "fabric", ...command], {
    ...nativeOptions,
    ...resources,
    signal,
    maxOutputBytes: 0,
    onStdout: stdout,
    onStderr(bytes) {
      if (observed !== undefined) {
        stderr(bytes);
        return;
      }
      const delimiter = bytes.indexOf(0);
      if (delimiter === -1) {
        probeChunks.push(bytes);
        return;
      }
      probeChunks.push(bytes.subarray(0, delimiter));
      observed = parseGuestProbe(Buffer.concat(probeChunks).toString("utf8"));
      stderr(bytes.subarray(delimiter + 1));
    },
  });
  if (observed === undefined) throw new Error("The native guest did not report its CPU and memory.");
  const { bootMs, execMs, stopMs } = result.timing;
  return {
    exitCode: result.exitCode,
    signalNumber: result.signalNumber,
    backend: { kind: result.backend, cost: "native", hypervisor: result.hypervisor, nativeLinuxImage: result.imageDigest },
    timings: { queuedMs: 0, bootMs, execMs, stopMs },
    observed,
  };
}
