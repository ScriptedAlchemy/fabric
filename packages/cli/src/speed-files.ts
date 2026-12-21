import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { bytesPerMiB, minimumMemoryMiB } from "@fabric/bench/speed";
import { parseExportName, parseJobId } from "@fabric/contract";
import { requestFileGrant } from "@fabric/client/file-grants";
import { openPeerMount } from "@fabric/client/peer-mount";
import type { ProviderAddress } from "@fabric/contract/membership";
import { hostLinks } from "@fabric/contract/transports";
import { detectRdma, probeTransports } from "@fabric/guest/rdma";
import { PeerSessions } from "@fabric/peer";
import { hostMemorySampler } from "@fabric/provider/host-memory";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { nativeAssetBase } from "./build-dir.ts";
import { nativePeer } from "./peer.ts";
import { shareCommand } from "./share.ts";

export const pageWork = [
  { size: 4096, requesters: 1 }, { size: 4096, requesters: 4 },
  { size: 2 * bytesPerMiB, requesters: 1 }, { size: 2 * bytesPerMiB, requesters: 4 },
] as const;

export function pageReads(bytes: number, size: number, requesters: number) {
  return Math.min(256, Math.max(4, Math.ceil(bytes / size / requesters)));
}

const speedFileMiB = (sizeMiB: number) => Math.max(sizeMiB, 2);

export function speedPageReadOffset(sizeMiB: number, requestSize: number, index: number) {
  const blocks = Math.floor(speedFileMiB(sizeMiB) * bytesPerMiB / requestSize);
  return (index % blocks) * requestSize;
}

export async function publishSpeedFiles(sizeMiB: number, peer: string, name: string, signal: AbortSignal, ready: () => void) {
  const directory = await mkdtemp(join(fabricHome(), ".speed-export-"));
  try {
    const file = await open(join(directory, "source"), "wx", 0o600);
    try {
      const block = Buffer.alloc(bytesPerMiB, 0x53);
      for (let i = 0; i < speedFileMiB(sizeMiB); i++) {
        signal.throwIfAborted();
        await file.writeFile(block);
      }
    } finally { await file.close(); }
    await shareCommand([directory, "--as", name, "--allow", peer, "--ttl", "10m"], signal, message => {
      if (message.startsWith("Exporting ")) ready();
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function useSpeedFiles(target: ProviderAddress, name: string, sizeMiB: number, rdma: boolean, local: string, signal: AbortSignal) {
  const key = await providerIdentity();
  const exportName = parseExportName(name);
  if (!exportName.ok) throw new Error(exportName.error.message);
  const nameValue = exportName.value;

  const helper = rdma ? (await detectRdma(nativeAssetBase, signal)).helper : undefined;
  const engine = helper ? await nativePeer(signal) : undefined;
  const bound = helper?.interfaces.filter(link => link.address === local);
  if (rdma && (!bound?.length || !engine)) return { reason: "needs RDMA: Fabric peer engine or active RoCEv2 interface unavailable" };
  const sessions = new PeerSessions({ key, localLinks: bound ?? hostLinks().filter(link => link.address === local),
    handle: async () => { throw new Error("Unexpected inbound speed request"); }, admit: async () => false,
    ...(engine && { native: { engine, memory: { floorMiB: minimumMemoryMiB, sample: hostMemorySampler() } },
      probe: probeTransports(helper, minimumMemoryMiB) }) });

  async function openLane() {
    const job = parseJobId(randomUUID());
    if (!job.ok) throw new Error(job.error.message);
    const grant = await requestFileGrant(target, key, { audience: key.id, job: job.value, export: nameValue, mode: "ro" }, signal);
    const fs = await openPeerMount(sessions, target, grant, { job: job.value, export: nameValue, mode: "ro" }, signal);
    try {
      const file = await fs.open("/source", { read: true, write: false, truncate: false, append: false });
      return {
        async read(offset: number, size: number) {
          let total = 0;
          while (total < size) {
            const payload = await file.read(offset + total, size - total);
            if (!payload.length || payload[0] !== 0x53 || payload.at(-1) !== 0x53) throw new Error("Unexpected speed export data");
            total += payload.length;
          }
        },
        transfer: () => fs.transfer("/"),
        close: () => fs.close(),
      };
    } catch (error) {
      await fs.close();
      throw error;
    }
  }

  const bytes = sizeMiB * bytesPerMiB;
  const lanes = [];
  try {
    for (let i = 0; i < 4; i++) lanes.push(await openLane());
    const [first] = lanes;
    if (!first) throw new Error("No filesystem benchmark lane");
    const samples = [];
    for (const { size, requesters } of pageWork) {
      const reads = pageReads(bytes, size, requesters);
      const from = performance.now();
      await Promise.all(lanes.slice(0, requesters).map(async lane => {
        for (let i = 0; i < reads; i++) await lane.read(speedPageReadOffset(sizeMiB, size, i), size);
      }));
      const elapsed = performance.now() - from;
      samples.push({ size, requesters, reads, ms: elapsed });
    }
    const start = performance.now();
    await first.read(0, bytes);
    const transfer = first.transfer();
    if (rdma && transfer?.protocol !== "rdma") return { reason: "needs RDMA: peer session did not carry file bytes over RoCEv2" };
    return { bytes, ms: performance.now() - start, samples };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("needs RDMA")) return { reason: error.message };
    throw error;
  } finally {
    try { await Promise.all(lanes.map(lane => lane.close())); }
    finally { sessions.close(); }
  }
}
