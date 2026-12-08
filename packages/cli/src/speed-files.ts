import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { bytesPerMiB, minimumMemoryMiB } from "@fabric/bench/speed";
import { parseExportName, parseJobId } from "@fabric/contract";
import { memberFetch, requestFileGrant } from "@fabric/client/file-grants";
import { openSharedFilesystem } from "@fabric/client/filesystem-client";
import type { FilesystemFetch } from "@fabric/client/filesystem-client";
import type { ProviderAddress } from "@fabric/contract/membership";
import { rootRdmaHelper } from "@fabric/guest/rdma";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { nodeAssetBase } from "./build-dir.ts";
import { openMountChannel } from "./mounted-rdma.ts";
import { shareCommand } from "./share.ts";

export const pageWork = [
  { size: 4096, requesters: 1 }, { size: 4096, requesters: 4 },
  { size: 2 * bytesPerMiB, requesters: 1 }, { size: 2 * bytesPerMiB, requesters: 4 },
] as const;

export async function publishSpeedFiles(sizeMiB: number, peer: string, name: string, signal: AbortSignal, ready: () => void) {
  const directory = await mkdtemp(join(fabricHome(), ".speed-export-"));
  try {
    const file = await open(join(directory, "source"), "wx", 0o600);
    try {
      const block = Buffer.alloc(bytesPerMiB, 0x53);
      for (let i = 0; i < Math.max(sizeMiB, 2); i++) {
        signal.throwIfAborted();
        await file.writeFile(block);
      }
    } finally { await file.close(); }
    await shareCommand([directory, "--as", name, "--allow", peer, "--ttl", "10m"], message => {
      if (message.startsWith("Exporting ")) ready();
    }, signal);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function useSpeedFiles(target: ProviderAddress, name: string, sizeMiB: number, rdma: boolean, local: string, signal: AbortSignal) {
  const key = await providerIdentity();
  const exportName = parseExportName(name);
  if (!exportName.ok) throw new Error(exportName.error.message);
  const nameValue = exportName.value;

  const helper = rdma ? await rootRdmaHelper(nodeAssetBase, signal) : undefined;
  const bound = helper?.interfaces.filter(link => link.address === local);
  if (rdma && !bound?.length) return { reason: "needs RDMA: Fabric helper or active RoCEv2 interface unavailable" };

  async function openLane() {
    const job = parseJobId(randomUUID());
    if (!job.ok) throw new Error(job.error.message);
    const grant = await requestFileGrant(target, key, { audience: key.id, job: job.value, export: nameValue, mode: "ro" }, signal);
    const channel = helper && await openMountChannel(target, key, grant, helper, minimumMemoryMiB, signal, bound);
    if (rdma && !channel) throw new Error("needs RDMA: could not open the selected Fabric RoCEv2 channel");
    const fetch = memberFetch(target, key);
    const data: FilesystemFetch = channel?.bind(grant, signal) ?? ((url, init) => {
      const path = new URL(String(url)).pathname;
      return fetch(new URL(path, target.url), init);
    });
    const fs = openSharedFilesystem(grant, { job: job.value, export: nameValue, mode: "ro",
      url: grant.url, exporter: grant.exporter, fetch: data, signal });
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
        async close() {
          try { await fs.close?.(); }
          finally { fetch.close(); await channel?.close(); }
        },
      };
    } catch (error) {
      fetch.close();
      await channel?.close();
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
      const reads = Math.min(256, Math.max(4, Math.ceil(bytes / size / requesters)));
      const from = performance.now();
      await Promise.all(lanes.slice(0, requesters).map(async lane => {
        for (let i = 0; i < reads; i++) await lane.read((i * size) % Math.max(size, bytes), size);
      }));
      const elapsed = performance.now() - from;
      samples.push({ size, requesters, reads, ms: elapsed });
    }
    const start = performance.now();
    await first.read(0, bytes);
    return { bytes, ms: performance.now() - start, samples };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("needs RDMA")) return { reason: error.message };
    throw error;
  } finally { await Promise.all(lanes.map(lane => lane.close())); }
}
