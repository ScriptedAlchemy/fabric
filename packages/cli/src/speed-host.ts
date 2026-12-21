import { execFile } from "node:child_process";
import { createCipheriv, createHash, randomFillSync } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, statfs } from "node:fs/promises";
import { networkInterfaces, release } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { sampleFleetHost } from "@fabric/bench/fleet";
import { bytesPerMiB, minimumFreeMiB, minimumMemoryMiB } from "@fabric/bench/speed";
import type { SpeedHost, SpeedRow } from "@fabric/bench/speed";
import { parseVmStat, readHostAvailableMemoryMiB } from "@fabric/provider/host-memory";
import { fabricHome } from "@fabric/provider/provider-identity";
import { DiskBackingError, requireDisk } from "@fabric/guest/disk-backing";
import { detectRdma } from "@fabric/guest/rdma";
import { errorMessage } from "@fabric/contract/wire";
import { nativeAssetBase } from "./build-dir.ts";

const exec = promisify(execFile);
const linux = process.platform === "linux";

async function swapUsedMiB() {
  if (linux) {
    const text = await readFile("/proc/meminfo", "utf8");
    const total = /^SwapTotal:\s*(\d+) kB$/m.exec(text)?.[1];
    const free = /^SwapFree:\s*(\d+) kB$/m.exec(text)?.[1];
    if (total && free) return (Number(total) - Number(free)) / 1024;
  } else {
    const { stdout } = await exec("/usr/sbin/sysctl", ["-n", "vm.swapusage"], { timeout: 3000 });
    const used = /used = (\d+(?:\.\d+)?)([KMG])/.exec(stdout);
    if (used) return Number(used[1]) * ({ K: 1 / 1024, M: 1, G: 1024 })[used[2] as "K" | "M" | "G"];
  }
  throw new Error("Could not read host swap use");
}

export async function hostResources(directory = fabricHome()) {
  const path = await realpath(directory);
  try { await requireDisk(path, "Speed benchmark files"); }
  catch (error) {
    if (!(error instanceof DiskBackingError)) throw error;
    const { kind, why } = error.backing;
    throw new Error(`FABRIC_HOME must be on a disk filesystem: ${kind === "memory" ? why : `nothing shows that it would reach a disk: ${why}`}`, { cause: error });
  }
  const disk = await statfs(path, { bigint: true });
  // Preflight can await vm_stat with the same budget as sysctl. Admission samples have a short synchronous deadline.
  const availableMiB = process.platform === "darwin"
    ? parseVmStat((await exec("/usr/bin/vm_stat", { timeout: 3000 })).stdout)
    : readHostAvailableMemoryMiB();
  if (availableMiB === undefined) throw new Error("Could not read host available memory");
  return { availableMiB, freeMiB: Number(disk.bsize * disk.bavail / BigInt(bytesPerMiB)) };
}

export function resourceRefusal({ availableMiB, freeMiB }: Pick<SpeedHost, "availableMiB" | "freeMiB">) {
  if (availableMiB < minimumMemoryMiB) return `Needs 20 GiB available memory (found ${availableMiB} MiB)`;
  if (freeMiB < minimumFreeMiB) return `Needs 50 GiB free disk (found ${freeMiB} MiB)`;
}

// A host can cross its floor part-way through a run. The phase it then refuses was skipped for a stated reason; it did not fail.
export function unmeasured(error: unknown): { status: "skipped" | "failed"; reason: string } {
  const reason = errorMessage(error);
  return { status: /^Needs (20|50) GiB /.test(reason) ? "skipped" : "failed", reason };
}

export async function guardHost(directory = fabricHome()) {
  const refusal = resourceRefusal(await hostResources(directory));
  if (refusal) throw new Error(refusal);
}

export async function sampleSpeedHost() {
  const [resources, sample, swap, page, { helper }] = await Promise.all([
    hostResources(), sampleFleetHost(), swapUsedMiB(),
    exec("/usr/bin/getconf", ["PAGESIZE"], { timeout: 3000 }), detectRdma(nativeAssetBase),
  ]);
  const interfaces = Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).flatMap(entry =>
    entry.family === "IPv4" ? [{ address: entry.address, netmask: entry.netmask }] : []));
  return {
    ...sample,
    host: { ...resources, id: sample.identity.id, kernel: release(), swapUsedMiB: swap, pageSize: Number(page.stdout.trim()) },
    interfaces,
    rdma: helper?.interfaces.map(entry => entry.address) ?? [],
  };
}

const ceilingLimits = {
  "disk-buffered-write": "Direct I/O or multi-file writes. Written in 256 MiB chunks, each with its fsync, for at most about 20 seconds.",
  "disk-buffered-read": "Cold reads. The file was just written and may be in the host cache.",
  "disk-direct-write": "Durable-write latency or random I/O. Written in 256 MiB chunks, each with its fsync, for at most about 20 seconds.",
  "disk-direct-read": "Random I/O or filesystem metadata performance.",
  "memory-copy": "Memory latency or bandwidth with concurrent cores.",
  "sha256": "Parallel hashing or the guest's instruction throughput.",
  "aes-256-gcm": "TLS framing, handshakes or AES decryption.",
} as const;
type Ceiling = keyof typeof ceilingLimits;

const diskChunkMiB = 256;
const diskBudgetMs = 20_000;

/** Whether a sequential disk write should start another chunk: the size is not reached and the time is not spent. */
export function keepWriting(writtenMiB: number, sizeMiB: number, elapsedMs: number) {
  return writtenMiB + Math.min(diskChunkMiB, sizeMiB) <= sizeMiB && elapsedMs < diskBudgetMs;
}

type DiskWriteMeasurement = { status: "measured"; bytes: number; unit: "MiB/s"; value: number }
  | { status: "failed"; reason: string };

/** A failed chunk invalidates the whole write sample, including any earlier completed chunks. */
export async function measureDiskWrite(sizeMiB: number, writeChunk: (first: boolean) => Promise<void>, signal: AbortSignal,
  now: () => number = () => performance.now()): Promise<DiskWriteMeasurement> {
  signal.throwIfAborted();
  const chunk = Math.min(diskChunkMiB, sizeMiB);
  const began = now();
  let written = 0, elapsed = 0;
  try {
    do {
      signal.throwIfAborted();
      await writeChunk(written === 0);
      signal.throwIfAborted();
      written += chunk;
      elapsed = now() - began;
    } while (keepWriting(written, sizeMiB, elapsed));
    return { status: "measured", bytes: written * bytesPerMiB, unit: "MiB/s", value: written * 1000 / elapsed };
  } catch (error) {
    signal.throwIfAborted();
    return { status: "failed", reason: error instanceof Error ? error.message.split("\n").at(-2) || error.message : String(error) };
  }
}

export async function measureSpeedHost(id: string, sizeMiB: number, signal: AbortSignal, home = fabricHome()): Promise<SpeedRow[]> {
  await guardHost(home);
  const rows: SpeedRow[] = [];
  async function measure(kind: Ceiling, work: () => Promise<void> | void, bytes = sizeMiB * bytesPerMiB) {
    signal.throwIfAborted();
    const label = { id: `${id}/${kind}`, host: id, resource: kind, path: "host", doesNotShow: ceilingLimits[kind] };
    const start = performance.now();
    try {
      await work();
      const ms = performance.now() - start;
      rows.push({ ...label, status: "measured", bytes, unit: "MiB/s", value: bytes / bytesPerMiB * 1000 / ms });
    } catch (error) {
      signal.throwIfAborted();
      rows.push({ ...label, status: "failed", reason: error instanceof Error ? error.message.split("\n").at(-2) || error.message : String(error) });
    }
  }
  signal.throwIfAborted();
  const dir = await mkdtemp(join(home, ".speed-disk-"));
  try {
    for (const mode of ["buffered", "direct"] as const) {
      const output = join(dir, mode);
      const write = `disk-${mode}-write` as const;
      const read = `disk-${mode}-read` as const;
      if (mode === "direct" && !linux) {
        for (const resource of [write, read]) rows.push({
          id: `${id}/${resource}`, host: id, resource, path: "host", doesNotShow: ceilingLimits[resource],
          status: "skipped", reason: "Direct I/O needs Linux dd and a filesystem with O_DIRECT",
        });
        continue;
      }
      // Write in chunks until the size is reached or the time is spent, and report the bytes written.
      // A probe cannot size the write: on 2026-12-08 the test disk took a 64 MiB probe at full speed and then
      // spent over 60 seconds on the 2 GiB that followed, while other work used the disk.
      const chunk = Math.min(diskChunkMiB, sizeMiB);
      const writeChunk = async (first: boolean) => {
        if (linux) {
          const outputFlags = [...(mode === "direct" ? ["direct"] : []), ...(first ? [] : ["append"])];
          await exec("dd", ["if=/dev/zero", `of=${output}`, "bs=1M", `count=${chunk}`, `conv=${first ? "fsync" : "notrunc,fsync"}`,
            ...(outputFlags.length ? [`oflag=${outputFlags.join(",")}`] : [])], { signal, timeout: 60_000 });
        } else {
          const { open } = await import("node:fs/promises");
          const handle = await open(output, first ? "wx" : "a", 0o600);
          try {
            const block = Buffer.alloc(bytesPerMiB);
            for (let i = 0; i < chunk; i++) { signal.throwIfAborted(); await handle.writeFile(block); }
            await handle.sync();
          } finally { await handle.close(); }
        }
      };
      const label = { id: `${id}/${write}`, host: id, resource: write, path: "host", doesNotShow: ceilingLimits[write] };
      const measured = await measureDiskWrite(sizeMiB, writeChunk, signal);
      rows.push({ ...label, ...measured });
      if (measured.status === "measured") await measure(read, async () => {
        await exec("dd", [`if=${output}`, "of=/dev/null", "bs=1048576", `count=${measured.bytes / bytesPerMiB}`,
          ...(mode === "direct" ? ["iflag=direct"] : [])], { signal, timeout: 60_000 });
      }, measured.bytes);
      else rows.push({ id: `${id}/${read}`, host: id, resource: read, path: "host", doesNotShow: ceilingLimits[read],
        status: "skipped", reason: "Sequential write did not complete" });
      await rm(output, { force: true });
    }
    const span = Math.min(256, sizeMiB);
    const source = Buffer.allocUnsafe(span * bytesPerMiB);
    for (let offset = 0; offset < source.length; offset += bytesPerMiB) randomFillSync(source, offset, bytesPerMiB);
    const target = Buffer.alloc(source.length, 1);
    const repeats = Math.ceil(512 / span);
    const bytes = source.length * repeats;
    await measure("memory-copy", () => {
      for (let i = 0; i < repeats; i++) source.copy(target);
    }, bytes);
    await measure("sha256", () => {
      const hash = createHash("sha256");
      for (let i = 0; i < repeats; i++) hash.update(source);
      hash.digest();
    }, bytes);
    await measure("aes-256-gcm", () => {
      const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32), Buffer.alloc(12));
      for (let i = 0; i < repeats; i++) for (let offset = 0; offset < source.length; offset += bytesPerMiB) {
        cipher.update(source.subarray(offset, offset + bytesPerMiB));
      }
      cipher.final();
      cipher.getAuthTag();
    }, bytes);
    return rows;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
