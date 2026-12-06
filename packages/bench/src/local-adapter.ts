import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { arch, cpus, loadavg, platform } from "node:os";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadNodeRemote } from "@fabric/client/node";
import { hash, isText } from "./derive.ts";
import type { Fabric, HostLoad, Job, MachineIdentity } from "./types.ts";

const execute = promisify(execFile);
const nodeDist = new URL("../../../dist/node/", import.meta.url);
const nativeImage = new URL(`../../../build/native-vm/${arch() === "x64" ? "x86_64" : arch()}/`, import.meta.url);

interface RuntimeOptions {
  cpus?: number;
  memoryMiB?: number;
  onEvent(event: { type: string }): void;
}

interface RuntimeResult {
  stdout: string | Buffer;
  stderr: string | Buffer;
  exitCode: number | null;
}

interface MachineRuntime {
  probeNativeJob(options: { assetBase: URL; imageDir: string }): Promise<
    { available: true } | { available: false; reason: string }
  >;
  run(command: string, args: readonly string[], options: RuntimeOptions & { kernel: Buffer; signal: AbortSignal }): Promise<RuntimeResult>;
  runNativeJob(command: string, args: readonly string[], options: RuntimeOptions & { assetBase: URL; imageDir: string }):
    Promise<RuntimeResult & { backend: string; imageDigest: string; stdoutTruncated: boolean }>;
}

async function sysctl(name: string): Promise<string> {
  return (await execute("sysctl", ["-n", name], { timeout: 2000 })).stdout.trim();
}

export async function readLocalMachineIdentity(): Promise<MachineIdentity> {
  const host = { architecture: arch(), platform: platform(), cores: cpus().length };
  if (host.platform === "darwin") {
    const [bootId, model, cpu] = await Promise.all([sysctl("kern.bootsessionuuid"), sysctl("hw.model"), sysctl("machdep.cpu.brand_string")]);
    if (!bootId) throw new Error("Could not read the host boot identifier");
    return { ...host, hardwareModel: `${model} (${cpu})`, id: hash(bootId.toLowerCase()) };
  }
  if (host.platform === "linux") {
    const [bootId, model] = await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      readFile("/sys/devices/virtual/dmi/id/product_name", "utf8").catch(() => readFile("/proc/device-tree/model", "utf8")).catch(() => ""),
    ]);
    if (!bootId.trim()) throw new Error("Could not read the host boot identifier");
    return { ...host, hardwareModel: model.replaceAll("\0", "").trim() || cpus()[0]?.model || "unknown", id: hash(bootId.trim().toLowerCase()) };
  }
  throw new Error(`Cannot read hardware identity for ${host.platform}`);
}

export function localLoadAverage() {
  const [one, five, fifteen] = loadavg();
  if (one === undefined || five === undefined || fifteen === undefined) throw new Error("Missing host load averages");
  return [one, five, fifteen] as const;
}

export async function sampleLocalHostLoad(): Promise<HostLoad> {
  const loadAverage = localLoadAverage();
  const sample = await execute("ps", ["-A", "-o", "pid=", "-o", "pcpu=", "-o", "comm="], {
    timeout: 1000, env: { ...process.env, LC_ALL: "C" },
  }).catch(() => undefined);
  if (!sample) return { loadAverage };
  const busiest = sample.stdout.split("\n").flatMap(row => {
    const match = /^\s*(\d+)\s+(\d+(?:\.\d+)?)\s+(.+)$/.exec(row);
    const command = match?.[3] && basename(match[3].trim());
    const cpu = Number(match?.[2]);
    if (!isText(command) || command === "ps" || Number(match?.[1]) === process.pid || !(cpu > 0)) return [];
    return [{ command, cpu }];
  }).sort((a, b) => b.cpu - a.cpu).slice(0, 5).map(entry => entry.command);
  return { loadAverage, busiest };
}

export async function localAdapter(): Promise<{ adapter: Fabric; nativeUnavailable?: string }> {
  const [remote, kernel, machineIdentity] = await Promise.all([
    loadNodeRemote(new URL("mf-manifest.json", nodeDist), "machine"),
    readFile(new URL("unkernel.wasm", nodeDist)),
    readLocalMachineIdentity(),
  ]);
  const machine = remote as MachineRuntime;
  const wasmSha256 = hash(kernel);
  const native = { assetBase: nodeDist, imageDir: fileURLToPath(nativeImage) };
  const probe = await machine.probeNativeJob(native);
  const backends = probe.available ? ["wasm", "native-vm"] : ["wasm"];
  const adapter: Fabric = {
    async listProviders() {
      return [{ name: "local", identity: machineIdentity, backends, load: await sampleLocalHostLoad() }];
    },
    async runJob({ provider, backend, command, args = [], cpus, memoryMiB }: Job, observe) {
      if (provider !== "local" || !backends.includes(backend)) throw new Error(`Unavailable target ${provider}/${backend}`);
      const onEvent = ({ type }: { type: string }) => {
        if (type === "boot" || type === "booted" || type === "exec" || type === "stop") observe(type);
      };
      const resources = { ...(cpus !== undefined && { cpus }), ...(memoryMiB !== undefined && { memoryMiB }), onEvent };
      if (backend === "wasm") {
        const result = await machine.run(command, args, { ...resources, kernel, signal: AbortSignal.timeout(90_000) });
        return { ...output(result), backend, imageSha256: wasmSha256 };
      }
      const result = await machine.runNativeJob(command, args, { ...resources, ...native });
      if (result.stdoutTruncated) throw new Error("Native job stdout was truncated");
      return { ...output(result), backend: result.backend, imageSha256: result.imageDigest };
    },
  };
  return probe.available ? { adapter } : { adapter, nativeUnavailable: probe.reason };
}

function output({ stdout, stderr, exitCode }: RuntimeResult) {
  return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
}
