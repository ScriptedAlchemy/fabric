import { randomBytes } from "node:crypto";
import { lstatSync, renameSync, statfsSync, unlinkSync } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage } from "node:http";
import { parseSha256 } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import type { GuestReceipt, GuestRoot, GuestRootOffer, JobId, JobTransfer, ProviderId, RootRdmaFrame, RootRdmaRequest, Sha256 } from "@fabric/contract";
import { buildFleetRoot, builderWorkDiskMiB, RootArchiveError, rootBuilderIdentity } from "@fabric/guest/root-image";
import { requireDisk } from "@fabric/guest/disk-backing";
import { rootRdmaPinnedMiB, startRootRdma } from "@fabric/guest/rdma";
import { defaultWorkDiskDirectory, diskFloorBytes, openWorkDisks, releaseWorkDisk, WorkDiskRefused } from "@fabric/guest/work-disk";
import type { WorkDisk, WorkDisks } from "@fabric/guest/work-disk";
import { socketTransferLink } from "@fabric/contract/membership-tls";
import { sharesIpv4Subnet } from "@fabric/contract/transports";
import type { RdmaHelper } from "@fabric/guest/rdma";

const MiB = 2 ** 20;
const GiB = 2 ** 30;
const stagingCap = 64 * GiB;
const stagingOwnerMs = 5 * 60_000;

export interface GuestRootImage {
  image: string;
  receipt: NonNullable<GuestReceipt["root"]>;
  transfer?: JobTransfer;
  [Symbol.asyncDispose](): Promise<void>;
}

interface RdmaReceiver {
  helper: RdmaHelper;
  nativeDigest: string;
}

type Received = { transferMs: number; buildMs: number };
type Staged = Received | { status: "fallback" | "failed"; reason: string };
type ReceiveRoot = (file: FileHandle) => Promise<Exclude<Staged, Received> | undefined>;
type StoredFile = { path: string; ino: bigint };
type UploadFile = StoredFile & { bytes: number };
interface RootEntry {
  path: string;
  ino: bigint;
  bytes: number;
  users: number;
  built?: { job: JobId; member: ProviderId; ms: number; transfer: JobTransfer; reservedUntil: number };
  used?: true;
}
interface UploadReservation { bytes: number; files: UploadFile[] }

function otherProcessRuns(pid: number) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return field(error, "code") === "EPERM"; }
}

/** One enrolled provider owns this directory under its exclusively bound FABRIC_HOME, with the older builds it replaces. */
export async function openGuestRoots(directory: string, native: Omit<Parameters<typeof buildFleetRoot>[4], "signal">,
  { cap = stagingCap, floor = diskFloorBytes, rdma, log, workDisks, freeBytes, inUseElsewhere = () => false }: {
    cap?: number; floor?: number; rdma?: RdmaReceiver; log?: (message: string) => void;
    /** The filesystem's free bytes. */
    freeBytes?: () => number;
    /** Where the root builder's VM gets its work disk. */
    workDisks?: Pick<WorkDisks, "allocate">;
    /** Whether an older build of this provider still has a job on the image. */
    inUseElsewhere?: (digest: Sha256) => boolean;
  } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  directory = await realpath(directory);
  await requireDisk(directory, "Root images");
  const filesystem = (await stat(directory, { bigint: true })).dev;
  // An older build of this provider may still be receiving an upload in its own directory.
  const staging = join(directory, `.upload-${process.pid}`);
  for (const name of await readdir(directory)) {
    const owner = /^\.upload(?:-(\d+))?$/.exec(name);
    if (owner && !otherProcessRuns(Number(owner[1] ?? 0))) await rm(join(directory, name), { recursive: true, force: true });
  }
  const images = new Map<Sha256, RootEntry>();
  let stored = 0;
  /** Adds the images on disk that this process does not know, such as those an older build published. */
  async function refresh() {
    for (const name of await readdir(directory)) {
      const digest = parseSha256(name);
      if (!digest.ok || images.has(digest.value)) continue;
      const path = join(directory, name);
      const info = await lstat(path, { bigint: true }).catch(() => undefined);
      if (!info?.isFile() || info.dev !== filesystem || images.has(digest.value)) continue;
      images.set(digest.value, { path, ino: info.ino, bytes: Number(info.size), users: 0 });
      stored += Number(info.size);
    }
  }
  await refresh();
  let uploadReservation: UploadReservation | undefined;
  let preparing: Promise<void> | undefined;
  let pinnedMiB = 0;
  const rdmaOffer = rdma && { builder: rootBuilderIdentity(rdma.nativeDigest) };

  const free = freeBytes ?? (() => {
    const { bavail, bsize } = statfsSync(directory);
    return bavail * bsize;
  });
  const diskBytes = () => free() - floor;

  function stagingRoom(logical = 0, allocated = 0) {
    return Math.max(0, Math.min(cap - stored + logical, diskBytes() + allocated));
  }

  function ownedFile(file: StoredFile, directory = false): BigIntStats | undefined {
    const info = lstatSync(file.path, { bigint: true, throwIfNoEntry: false });
    if (info && (directory ? info.isDirectory() : info.isFile()) && info.dev === filesystem && info.ino === file.ino) return info;
  }

  function currentImage(digest: Sha256) {
    const entry = images.get(digest);
    if (!entry) return;
    const info = ownedFile(entry);
    if (info?.size === BigInt(entry.bytes)) {
      return { entry, allocated: info.nlink === 1n ? Number(info.blocks) * 512 : 0 };
    }
    images.delete(digest);
    stored -= entry.bytes;
  }

  function unallocatedBytes() {
    if (!uploadReservation) return 0;
    let unallocated = uploadReservation.bytes;
    for (const file of uploadReservation.files) unallocated -= Math.min(file.bytes, Number(ownedFile(file)?.blocks ?? 0n) * 512);
    return unallocated;
  }

  function reserveUpload(bytes: number) {
    const available = stagingRoom();
    if (bytes > available) return available;
    uploadReservation = { bytes, files: [] };
    return undefined;
  }

  async function openUploadFile(path: string, bytes: number) {
    const file = await open(path, "wx", 0o600);
    try {
      const info = await file.stat({ bigint: true });
      if (info.dev !== filesystem) throw new Error(`The upload file ${path} is on another filesystem`);
      const owned = { path, ino: info.ino, bytes };
      uploadReservation!.files.push(owned);
      return { file, owned };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  function idle(digest: Sha256, entry: RootEntry) {
    return !entry.users && !inUseElsewhere(digest) && (!entry.built || entry.used || entry.built.reservedUntil <= performance.now());
  }

  async function reclaim(enough: () => boolean, signal: AbortSignal) {
    let reclaimed = 0;
    try {
      for (const digest of images.keys()) {
        const image = currentImage(digest);
        if (!image || !idle(digest, image.entry)) continue;
        if (enough()) break;
        signal.throwIfAborted();
        const { entry, allocated } = image;
        images.delete(digest);
        try {
          await rm(entry.path, { force: true });
        } catch (error) {
          images.set(digest, entry);
          throw error;
        }
        stored -= entry.bytes;
        reclaimed += allocated;
      }
    } finally {
      if (reclaimed) log?.(`fabric: reclaimed ${reclaimed} bytes of idle root images`);
    }
  }

  function idleSpace() {
    let logical = 0, allocated = 0;
    for (const digest of images.keys()) {
      const image = currentImage(digest);
      if (!image || !idle(digest, image.entry)) continue;
      logical += image.entry.bytes;
      allocated += image.allocated;
    }
    return { logical, allocated };
  }

  function stagingBytes() {
    const { logical, allocated } = idleSpace();
    return stagingRoom(logical, allocated);
  }

  async function stage(root: GuestRoot, job: JobId, member: ProviderId, signal: AbortSignal,
    imageOnly: boolean, rdmaPinnedMiB: number, transfer: JobTransfer, receive: ReceiveRoot): Promise<Staged | string> {
    if (preparing) return "This provider is already preparing a root";
    const required = root.imageBytes + (imageOnly ? 0 : root.archiveBytes);
    const free = stagingBytes();
    if (required > free) return `Root staging needs ${required} bytes of disk space, with ${free} available within the cache cap and disk floor`;

    const finished = Promise.withResolvers<void>();
    preparing = finished.promise;
    pinnedMiB = rdmaPinnedMiB;
    let stagingOwner: StoredFile | undefined;
    let upload: UploadReservation | undefined;
    let workDisk: WorkDisk | undefined;
    try {
      signal.throwIfAborted();
      await reclaim(() => required <= stagingRoom(), signal);
      const archive = join(staging, "root.tar");
      const image = join(staging, "root.img");
      const published = join(directory, root.sha256);
      const available = reserveUpload(required);
      if (available !== undefined) return `Root staging needs ${required} bytes of disk space, with ${available} available after reclamation`;
      upload = uploadReservation;
      if (!imageOnly) {
        const builder = workDisks ?? await openWorkDisks(native.workDiskDir ?? defaultWorkDiskDirectory(), {
          pendingBytes: on => on === filesystem ? unallocatedBytes() : 0,
        });
        try { workDisk = await builder.allocate(builderWorkDiskMiB, signal); }
        catch (error) {
          if (error instanceof WorkDiskRefused) return error.message;
          throw error;
        }
      }
      signal.throwIfAborted();
      await mkdir(staging, { mode: 0o700 });
      const stageInfo = await lstat(staging, { bigint: true });
      if (!stageInfo.isDirectory() || stageInfo.dev !== filesystem) throw new Error(`The upload directory ${staging} is not on its store's filesystem`);
      stagingOwner = { path: staging, ino: stageInfo.ino };
      signal.throwIfAborted();
      const started = performance.now();
      const incoming = await openUploadFile(imageOnly ? image : archive, imageOnly ? root.imageBytes : root.archiveBytes);
      let refused;
      try { refused = await receive(incoming.file); }
      finally { await incoming.file.close(); }
      pinnedMiB = 0;
      if (refused) return refused;
      if (ownedFile(incoming.owned)?.size !== BigInt(incoming.owned.bytes)) throw new RootArchiveError("The received root file changed during staging.");
      const transferMs = Math.round(performance.now() - started);
      let buildMs = 0;
      let result = incoming.owned;
      if (!imageOnly) {
        if (root.imageBytes > diskBytes()) throw new Error("Root image no longer fits above the provider's disk floor");
        const output = await openUploadFile(image, root.imageBytes);
        try { buildMs = await buildFleetRoot(archive, output.file, image, root, { ...native, signal, ...(workDisk && { workDisk }) }); }
        finally { await output.file.close(); }
        result = output.owned;
        await rm(archive);
        uploadReservation = { bytes: root.imageBytes, files: [result] };
      }
      if (ownedFile(result)?.size !== BigInt(root.imageBytes)) throw new RootArchiveError("The built root image changed before publication.");
      signal.throwIfAborted();
      renameSync(image, published);
      uploadReservation = undefined;
      const previous = images.get(root.sha256);
      if (previous) stored -= previous.bytes;
      images.set(root.sha256, {
        path: published, ino: result.ino, bytes: root.imageBytes, users: 0,
        built: { job, member, ms: buildMs, transfer, reservedUntil: performance.now() + stagingOwnerMs },
      });
      stored += root.imageBytes;
      return { transferMs, buildMs };
    } finally {
      try {
        if (workDisk) await releaseWorkDisk(workDisk);
        if (stagingOwner && ownedFile(stagingOwner, true)) {
          for (const file of upload?.files ?? []) {
            if (ownedFile(file)) unlinkSync(file.path);
          }
          await rmdir(staging).catch(error => {
            if (field(error, "code") !== "ENOTEMPTY" && field(error, "code") !== "ENOENT") throw error;
          });
        }
      }
      finally { uploadReservation = undefined; pinnedMiB = 0; preparing = undefined; finished.resolve(); }
    }
  }

  return {
    offer(): GuestRootOffer {
      const available = stagingBytes();
      return { cached: [...images.keys()], stagingBytes: preparing ? 0 : available, ...(rdmaOffer && { rdma: rdmaOffer }) };
    },
    pinnedMiB: () => pinnedMiB,
    refresh,
    inUse: () => [...images].filter(([, entry]) => entry.users).map(([digest]) => digest),
    filesystem,
    /** What this store has promised on `on` and not yet allocated. Nothing, when its images live on another filesystem. */
    pendingBytes: (on = filesystem) => on === filesystem ? unallocatedBytes() : 0,
    reclaimableBytes: (on: bigint) => on === filesystem ? idleSpace().allocated : 0,
    /** Remove idle images until `bytes` more fit above the disk floor on `on`. */
    async reclaimDisk(bytes: number, signal: AbortSignal, on = filesystem) {
      if (on === filesystem) await reclaim(() => bytes <= diskBytes() - unallocatedBytes(), signal);
    },
    async settled() {
      await preparing;
    },
    has: (sha256: Sha256) => currentImage(sha256) !== undefined,
    async discard(sha256: Sha256, job: JobId, member: ProviderId) {
      await preparing;
      const found = currentImage(sha256)?.entry;
      if (!found) return false;
      if (found.built?.job !== job || found.built.member !== member) throw new Error("Root is owned by another job");
      if (found.users) throw new Error("Root is still in use");
      images.delete(sha256);
      try {
        await rm(found.path, { force: true });
        stored -= found.bytes;
        return true;
      } catch (error) {
        images.set(sha256, found);
        throw error;
      }
    },
    acquire(sha256: Sha256, job: JobId, member: ProviderId): GuestRootImage | undefined {
      const found = currentImage(sha256)?.entry;
      if (!found) return;
      const built = found.built?.job === job && found.built.member === member ? found.built : undefined;
      const receipt: GuestRootImage["receipt"] = built
        ? { sha256, cache: "miss", buildMs: built.ms }
        : { sha256, cache: "hit" };
      if (built) found.used = true;
      found.users++;
      // The oldest idle images are considered first.
      images.delete(sha256);
      images.set(sha256, found);
      let released = false;
      return { image: found.path, receipt, ...(built && { transfer: built.transfer }), async [Symbol.asyncDispose]() {
        if (released) return;
        released = true;
        found.users--;
      } };
    },
    stage(request: IncomingMessage, root: GuestRoot, job: JobId, member: ProviderId, signal: AbortSignal, accept: () => void) {
      const transfer = { kind: "root", protocol: "tls", links: [socketTransferLink(request.socket, "receiver")] } as const;
      return stage(root, job, member, signal, false, 0, transfer, async file => {
        accept();
        const output = file.createWriteStream({ highWaterMark: MiB });
        await pipeline(request, output, { signal });
        if (!request.complete || output.bytesWritten !== root.archiveBytes) throw new RootArchiveError("The root archive upload is incomplete.");
        return undefined;
      });
    },
    async stageRdma(request: RootRdmaRequest, root: GuestRoot, job: JobId, member: ProviderId, signal: AbortSignal,
      headroomMiB: number, memoryFloorMiB: number, connect: (frame: Extract<RootRdmaFrame, { status: "connect" }>) => void): Promise<Staged | string> {
      const fallback = { status: "fallback", reason: "RoCE is unavailable for this root" } as const;
      if (!rdma || !rdmaOffer || (request.builder && request.builder !== rdmaOffer.builder) || !request.links.every(link =>
        rdma.helper.interfaces.some(local => local.address === link.receiver && sharesIpv4Subnet(local, link.sender)))) return fallback;
      const bytes = request.builder ? root.imageBytes : root.archiveBytes;
      const pinned = rootRdmaPinnedMiB(bytes, request.links.length);
      if (pinned > headroomMiB) return fallback;
      const transfer = { kind: "root", protocol: "rdma", links: request.links } as const;
      return stage(root, job, member, signal, !!request.builder, pinned, transfer, async file => {
        const secret = parseSha256(randomBytes(32).toString("hex"));
        if (!secret.ok) throw new Error(secret.error.message);
        const child = startRootRdma(rdma.helper.path, ["receive", "3", String(bytes), root.sha256, String(memoryFloorMiB),
          ...request.links.flatMap(link => [link.receiver, link.sender, "0"])], secret.value, signal, file.fd);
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
          if (result.code !== 0 || last.value !== "OK 0" || (await file.stat()).size !== bytes) {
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
