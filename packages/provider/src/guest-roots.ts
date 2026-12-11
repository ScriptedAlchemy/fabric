import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, statfsSync } from "node:fs";
import { copyFile, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage } from "node:http";
import { parseSha256 } from "@fabric/contract";
import type { GuestReceipt, GuestRoot, GuestRootOffer, JobId, JobTransfer, ProviderId, RootRdmaFrame, RootRdmaRequest, Sha256 } from "@fabric/contract";
import { buildFleetRoot, RootArchiveError, rootBuilderIdentity } from "@fabric/guest/root-image";
import { startRootRdma } from "@fabric/guest/rdma";
import { socketTransferLink } from "@fabric/contract/membership-tls";
import { sharesIpv4Subnet } from "@fabric/contract/transports";
import type { rootRdmaHelper } from "@fabric/guest/rdma";

const MiB = 2 ** 20;
const GiB = 2 ** 30;
const stagingCap = 64 * GiB;
const diskFloor = 10 * GiB;
const stagingOwnerMs = 5 * 60_000;

export interface GuestRootImage {
  image: string;
  receipt: NonNullable<GuestReceipt["root"]>;
  transfer?: JobTransfer;
  [Symbol.asyncDispose](): Promise<void>;
}

interface RdmaReceiver {
  helper: NonNullable<Awaited<ReturnType<typeof rootRdmaHelper>>>;
  nativeDigest: string;
  memoryDirectory: string;
  log?: (message: string) => void;
}

type Received = { transferMs: number; buildMs: number };
type Staged = Received | { status: "fallback" | "failed"; reason: string };
type ReceiveRoot = (path: string) => Promise<Exclude<Staged, Received> | undefined>;
type RootStorage =
  | { kind: "durable"; path: string }
  | { kind: "volatile"; path: string; users: number; persistence: "active" | "failed" };
interface RootEntry {
  storage: RootStorage;
  bytes: number;
  users: number;
  built?: { job: JobId; member: ProviderId; ms: number; transfer: JobTransfer; reservedUntil: number };
  used?: true;
}

/** One enrolled provider owns this directory under its exclusively bound FABRIC_HOME. */
export async function openGuestRoots(directory: string, native: Omit<Parameters<typeof buildFleetRoot>[3], "signal">,
  { cap = stagingCap, floor = diskFloor, rdma, log }: {
    cap?: number; floor?: number; rdma?: RdmaReceiver; log?: (message: string) => void;
  } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = join(directory, ".upload");
  await rm(staging, { recursive: true, force: true });
  // The provider already owns this root store exclusively. Clear the matching volatile staging
  // directory after a crash. Durable files use the same names as the TLS-built images.
  let memory = rdma && join(rdma.memoryDirectory,
    `fabric-roots-${process.getuid?.()}-${createHash("sha256").update(await realpath(directory)).digest("hex")}`);
  if (memory) {
    try {
      await rm(memory, { recursive: true, force: true });
      await mkdir(memory, { mode: 0o700 });
    } catch (error) {
      rdma?.log?.(`fabric: RoCE staging is unavailable: ${String(error)}`);
      memory = undefined;
    }
  }
  const images = new Map<Sha256, RootEntry>();
  for (const name of await readdir(directory)) {
    const path = join(directory, name);
    if (/^\.persist\.[a-f0-9]{64}$/.test(name)) {
      await rm(path, { force: true });
      continue;
    }
    const digest = parseSha256(name);
    if (!digest.ok) continue;
    const info = await stat(path);
    if (info.isFile()) images.set(digest.value, { storage: { kind: "durable", path }, bytes: info.size, users: 0 });
  }
  let stored = [...images.values()].reduce((sum, image) => sum + image.bytes, 0);
  let pendingDiskBytes = 0;
  let preparing: Promise<void> | undefined;
  let pinnedMiB = 0;
  const flushes = new Set<Promise<void>>();
  const rdmaOffer = memory && rdma && { builder: rootBuilderIdentity(rdma.nativeDigest) };

  function diskBytes() {
    const { bavail, bsize } = statfsSync(directory);
    return bavail * bsize - floor;
  }

  function freeBytes(reclaimable = 0, reclaimableDisk = 0) {
    return Math.max(0, Math.min(cap - stored + reclaimable, diskBytes() - pendingDiskBytes + reclaimableDisk));
  }

  function persisting(entry: RootEntry) {
    return entry.storage.kind === "volatile" && entry.storage.persistence === "active";
  }

  function idle(entry: RootEntry) {
    // Give the upload's job a bounded handoff window even if it has not acquired the image yet.
    return !entry.users && !persisting(entry) &&
      (!entry.built || entry.used || entry.built.reservedUntil <= performance.now());
  }

  async function reclaim(required: number, signal: AbortSignal) {
    let reclaimed = 0;
    try {
      for (const [digest, entry] of images) {
        if (!idle(entry)) continue;
        if (required <= freeBytes()) break;
        if (entry.storage.kind === "volatile" && required <= cap - stored) continue;
        signal.throwIfAborted();
        // Remove the offer synchronously before unlinking. An acquire either got
        // here first and pinned the entry, or now sees a cache miss.
        images.delete(digest);
        try {
          await rm(entry.storage.path, { force: true });
        } catch (error) {
          images.set(digest, entry);
          throw error;
        }
        stored -= entry.bytes;
        reclaimed += entry.bytes;
      }
    } finally {
      if (reclaimed) log?.(`fabric: reclaimed ${reclaimed} bytes of idle root images`);
    }
  }

  function stagingBytes() {
    let reclaimable = 0;
    let reclaimableDisk = 0;
    for (const entry of images.values()) if (idle(entry)) {
      reclaimable += entry.bytes;
      if (entry.storage.kind === "durable") reclaimableDisk += entry.bytes;
    }
    return freeBytes(reclaimable, reclaimableDisk);
  }

  function persistImage(digest: Sha256, entry: RootEntry, resident: Extract<RootStorage, { kind: "volatile" }>) {
    const source = resident.path;
    const partial = join(directory, `.persist.${digest}`);
    const target = join(directory, digest);
    pendingDiskBytes += entry.bytes;
    const flushed = (async () => {
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (diskBytes() < pendingDiskBytes) {
            rdma?.log?.(`fabric: Could not persist ${digest}: insufficient space above the provider's disk floor`);
            return;
          }
          try {
            await copyFile(source, partial);
            const file = await open(partial, "r");
            try { await file.sync(); }
            finally { await file.close(); }
            await rename(partial, target);
          } catch (error) {
            rdma?.log?.(`fabric: Could not persist ${digest}: ${String(error)}`);
            await rm(partial, { force: true });
            // Retry once, without giving up the reservation.
            continue;
          }
          entry.storage = { kind: "durable", path: target };
          if (resident.users === 0) await rm(source, { force: true });
          return;
        }
      } catch (error) {
        rdma?.log?.(`fabric: Could not finish persisting ${digest}: ${String(error)}`);
      } finally {
        pendingDiskBytes -= entry.bytes;
        if (entry.storage === resident) resident.persistence = "failed";
      }
    })();
    flushes.add(flushed);
    void flushed.then(() => flushes.delete(flushed), () => flushes.delete(flushed));
  }

  async function stage(root: GuestRoot, job: JobId, member: ProviderId, signal: AbortSignal,
    imageOnly: boolean, reserveMiB: number, transfer: JobTransfer, receive: ReceiveRoot): Promise<Staged | string> {
    if (preparing) return "This provider is already preparing a root";
    const required = root.imageBytes + (imageOnly ? 0 : root.archiveBytes);
    const free = stagingBytes();
    if (required > free) return `Root staging needs ${required} bytes of disk space, with ${free} available within the cache cap and disk floor`;

    // A retired lease can still be unlinking its volatile file when the same digest is staged again.
    const rdmaPath = reserveMiB > 0 && memory ? join(memory, `${root.sha256}.${randomBytes(8).toString("hex")}`) : undefined;
    let resident = false;
    const finished = Promise.withResolvers<void>();
    preparing = finished.promise;
    pinnedMiB = reserveMiB;
    try {
      signal.throwIfAborted();
      await reclaim(required, signal);
      const available = freeBytes();
      if (required > available) return `Root staging needs ${required} bytes of disk space, with ${available} available after reclamation`;
      await mkdir(staging, { mode: 0o700 });
      signal.throwIfAborted();
      const archive = !imageOnly && rdmaPath ? rdmaPath : join(staging, "root.tar");
      const image = imageOnly && rdmaPath ? rdmaPath : join(staging, "root.img");
      const started = performance.now();
      const refused = await receive(imageOnly ? image : archive);
      pinnedMiB = 0;
      if (refused) return refused;
      const transferMs = Math.round(performance.now() - started);
      let buildMs = 0;
      if (!imageOnly) {
        const { bavail, bsize } = statfsSync(directory);
        if (root.imageBytes > bavail * bsize - floor) throw new Error("Root image no longer fits above the provider's disk floor");
        buildMs = await buildFleetRoot(archive, image, root, { ...native, signal });
        await rm(archive);
      }
      signal.throwIfAborted();
      const storage: RootStorage = imageOnly
        ? { kind: "volatile", path: image, users: 0, persistence: "active" }
        : { kind: "durable", path: join(directory, root.sha256) };
      const entry: RootEntry = {
        storage, bytes: root.imageBytes, users: 0,
        built: { job, member, ms: buildMs, transfer, reservedUntil: performance.now() + stagingOwnerMs },
      };
      if (storage.kind === "volatile") {
        resident = true;
        persistImage(root.sha256, entry, storage);
      } else await rename(image, storage.path);
      images.set(root.sha256, entry);
      stored += root.imageBytes;
      return { transferMs, buildMs };
    } finally {
      try {
        if (rdmaPath && !resident) await rm(rdmaPath, { force: true });
        await rm(staging, { recursive: true, force: true });
      } finally { pinnedMiB = 0; preparing = undefined; finished.resolve(); }
    }
  }

  return {
    offer(): GuestRootOffer {
      return { cached: [...images.keys()], stagingBytes: preparing ? 0 : stagingBytes(), ...(rdmaOffer && { rdma: rdmaOffer }) };
    },
    pinnedMiB: () => pinnedMiB,
    async settled() {
      await preparing;
      await Promise.all([...flushes]);
      if (memory) await rm(memory, { recursive: true, force: true });
    },
    has: (sha256: Sha256) => images.has(sha256),
    async discard(sha256: Sha256, job: JobId, member: ProviderId) {
      await preparing;
      const found = images.get(sha256);
      if (!found) return false;
      if (found.built?.job !== job || found.built.member !== member) throw new Error("Root is owned by another job");
      if (found.users || persisting(found)) throw new Error("Root is still in use or being persisted");
      images.delete(sha256);
      try {
        await rm(found.storage.path, { force: true });
        stored -= found.bytes;
        return true;
      } catch (error) {
        images.set(sha256, found);
        throw error;
      }
    },
    acquire(sha256: Sha256, job: JobId, member: ProviderId): GuestRootImage | undefined {
      const found = images.get(sha256);
      if (!found) return;
      const built = found.built?.job === job && found.built.member === member ? found.built : undefined;
      const receipt: GuestRootImage["receipt"] = built
        ? { sha256, cache: "miss", buildMs: built.ms }
        : { sha256, cache: "hit" };
      const { storage } = found;
      const image = storage.path;
      if (built) found.used = true;
      found.users++;
      // The oldest idle images are considered first.
      images.delete(sha256);
      images.set(sha256, found);
      if (storage.kind === "volatile") storage.users++;
      let released = false;
      return { image, receipt, ...(built && { transfer: built.transfer }), async [Symbol.asyncDispose]() {
        if (released) return;
        released = true;
        found.users--;
        if (storage.kind === "volatile" && --storage.users === 0 && found.storage !== storage) {
          await rm(image, { force: true }).catch(error => rdma?.log?.(`fabric: Could not clean up ${image}: ${String(error)}`));
        }
      } };
    },
    stage(request: IncomingMessage, root: GuestRoot, job: JobId, member: ProviderId, signal: AbortSignal, accept: () => void) {
      const transfer = { kind: "root", protocol: "tls", links: [socketTransferLink(request.socket, "receiver")] } as const;
      return stage(root, job, member, signal, false, 0, transfer, async archive => {
        accept();
        const output = createWriteStream(archive, { flags: "wx", mode: 0o600, highWaterMark: MiB });
        await pipeline(request, output, { signal });
        if (!request.complete || output.bytesWritten !== root.archiveBytes) throw new RootArchiveError("The root archive upload is incomplete.");
        return undefined;
      });
    },
    async stageRdma(request: RootRdmaRequest, root: GuestRoot, job: JobId, member: ProviderId, signal: AbortSignal,
      headroomMiB: number, memoryFloorMiB: number, connect: (frame: Extract<RootRdmaFrame, { status: "connect" }>) => void): Promise<Staged | string> {
      const fallback = { status: "fallback", reason: "RoCE is unavailable for this root" } as const;
      if (!rdma || !memory || !rdmaOffer || (request.builder && request.builder !== rdmaOffer.builder) || !request.links.every(link =>
        rdma.helper.interfaces.some(local => local.address === link.receiver && sharesIpv4Subnet(local, link.sender)))) return fallback;
      const bytes = request.builder ? root.imageBytes : root.archiveBytes;
      const reserve = Math.ceil(bytes / MiB);
      const { bavail, bsize } = statfsSync(memory);
      if (reserve > headroomMiB || bytes > bavail * bsize) return fallback;
      const transfer = { kind: "root", protocol: "rdma", links: request.links } as const;
      return stage(root, job, member, signal, !!request.builder, reserve, transfer, async path => {
        const secret = parseSha256(randomBytes(32).toString("hex"));
        if (!secret.ok) throw new Error(secret.error.message);
        const child = startRootRdma(rdma.helper.path, ["receive", path, String(bytes), root.sha256, String(memoryFloorMiB),
          ...request.links.flatMap(link => [link.receiver, link.sender, "0"])], secret.value, signal);
        try {
          const first = await child.lines.next();
          const announced = (first.value ?? "").match(/^READY((?: [0-9]{1,5})+)$/)?.[1];
          signal.throwIfAborted();
          if (!announced) return fallback;
          const ports = announced.trim().split(" ").map(Number);
          if (ports.length !== request.links.length || ports.some(port => port < 1 || port > 65535)) {
            throw new Error("The RDMA helper returned invalid ports");
          }
          connect({ status: "connect", ports, secret: secret.value });
          const last = await child.lines.next();
          const result = await child.completion;
          signal.throwIfAborted();
          if (result.code === 75) return fallback;
          if (result.code !== 0 || last.value !== "OK 0" || (await stat(path)).size !== bytes) {
            return { status: "failed", reason: result.reason || "RDMA transfer did not verify" };
          }
          return undefined;
        } finally {
          child.stop();
          await child.completion;
        }
      });
    },
  };
}

export type GuestRoots = Awaited<ReturnType<typeof openGuestRoots>>;
