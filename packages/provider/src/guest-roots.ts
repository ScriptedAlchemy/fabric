import { randomBytes } from "node:crypto";
import { lstatSync, renameSync, statfsSync, unlinkSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { IncomingMessage } from "node:http";
import { guestArchitecture, parseSha256 } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import type { GuestImageFetch, GuestImageRoot, GuestReceipt, GuestRoot, GuestRootOffer, JobId, JobTransfer, ProviderId, RootRdmaFrame, RootRdmaRequest, Sha256 } from "@fabric/contract";
import { buildFleetRoot, builderWorkDiskMiB, RootArchiveError, rootBuilderIdentity } from "@fabric/guest/root-image";
import { flattenLayers } from "@fabric/guest/image-layers";
import { requireDisk } from "@fabric/guest/disk-backing";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { rootRdmaPinnedMiB, startRootRdma } from "@fabric/guest/rdma";
import { defaultWorkDiskDirectory, diskFloorBytes, openWorkDisks, releaseWorkDisk, WorkDiskRefused } from "@fabric/guest/work-disk";
import type { WorkDisk, WorkDisks } from "@fabric/guest/work-disk";
import { socketTransferLink } from "@fabric/contract/membership-tls";
import { sharesIpv4Subnet } from "@fabric/contract/transports";
import type { RdmaHelper } from "@fabric/guest/rdma";
import { openRegistryImage } from "./image-registry.ts";
import type { RegistryLayer } from "./image-registry.ts";

const MiB = 2 ** 20;
const GiB = 2 ** 30;
const stagingCap = 64 * GiB;
const stagingOwnerMs = 5 * 60_000;
/** The most layers one provider downloads at once. A home router fails under many new connections. */
const layerDownloads = 3;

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
  /** The job it was staged for. `ms` is absent when another provider on this machine had built it. */
  built?: { job: JobId; member: ProviderId; ms?: number; transfer?: JobTransfer; reservedUntil: number };
  used?: true;
}
interface UploadReservation { bytes: number; files: UploadFile[] }

/** Staging does not fit now. The caller may try again. */
class StagingRefused extends Error {}

function otherProcessRuns(pid: number) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return field(error, "code") === "EPERM"; }
}

/** One enrolled provider owns this directory under its exclusively bound FABRIC_HOME, with the older builds it replaces. */
export async function openGuestRoots(directory: string, native: Omit<Parameters<typeof buildFleetRoot>[4], "signal">,
  { cap = stagingCap, floor = diskFloorBytes, rdma, log, workDisks, freeBytes, inUseElsewhere = () => false, shared: sharedDirectory, registryFetch }: {
    cap?: number; floor?: number; rdma?: RdmaReceiver; log?: (message: string) => void;
    /** The filesystem's free bytes. */
    freeBytes?: () => number;
    /** Where the root builder's VM gets its work disk. */
    workDisks?: Pick<WorkDisks, "allocate">;
    /** Whether an older build of this provider still has a job on the image. */
    inUseElsewhere?: (digest: Sha256) => boolean;
    /** Where this user's providers on this machine share the images they fetch, as hard links to one file. */
    shared?: string;
    registryFetch?: typeof globalThis.fetch;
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

  /**
   * The machine's shared images. Each is one more hard link to the file its providers hold, so the link count says
   * who still uses it and a provider that dies or is removed corrupts nothing. SQLite holds each image's lock and
   * the kernel drops it with its process. Only a complete, synced image is ever linked here.
   */
  async function openShared(path: string) {
    try {
      await mkdir(path, { recursive: true, mode: 0o700 });
      const real = await realpath(path);
      const info = await lstat(real, { bigint: true });
      if (info.dev !== filesystem) throw new Error("it is on another filesystem than this provider's images");
      if (process.getuid && info.uid !== BigInt(process.getuid()) || info.mode & 0o022n) throw new Error("other users can write to it");
      return real;
    } catch (error) {
      log?.(`fabric: This provider does not share images through ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
  const shared = sharedDirectory === undefined ? undefined : await openShared(sharedDirectory);

  function sharedImage(digest: Sha256) {
    if (shared === undefined) return;
    const path = join(shared, digest);
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (info?.isFile() && info.dev === filesystem && info.size > 0n && (!process.getuid || info.uid === BigInt(process.getuid()))) return { path, info };
  }
  const tryShared = (digest: Sha256) => tryRootBuildLock(join(shared!, `${digest}.lock`));

  /** Take a link to an image another provider on this machine has. The caller holds its lock. */
  async function adopt(digest: Sha256, built?: RootEntry["built"]) {
    const found = sharedImage(digest);
    if (!found) return false;
    const path = join(directory, digest);
    try { await link(found.path, path); }
    catch (error) { if (field(error, "code") !== "EEXIST") throw error; }
    const info = await lstat(path, { bigint: true });
    if (!info.isFile()) throw new Error(`${path} is not a root image`);
    const previous = images.get(digest);
    if (previous) stored -= previous.bytes;
    images.set(digest, { path, ino: info.ino, bytes: Number(info.size), users: previous?.users ?? 0, ...(built && { built }) });
    stored += Number(info.size);
    return true;
  }
  // An image that lost its last provider, by a crash or a removed home, gets an owner again and can then be reclaimed.
  for (const name of shared === undefined ? [] : await readdir(shared)) {
    const digest = parseSha256(name);
    if (!digest.ok || sharedImage(digest.value)?.info.nlink !== 1n) continue;
    using lock = await tryShared(digest.value);
    if (lock && sharedImage(digest.value)?.info.nlink === 1n) await adopt(digest.value);
  }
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
      const links = sharedImage(digest)?.info.ino === info.ino ? 2n : 1n;
      return { entry, allocated: info.nlink === links ? Number(info.blocks) * 512 : 0 };
    }
    images.delete(digest);
    stored -= entry.bytes;
  }

  const allocatedBytes = (upload: UploadReservation) => upload.files.reduce((sum, file) =>
    sum + Math.min(file.bytes, Number(ownedFile(file)?.blocks ?? 0n) * 512), 0);
  const unallocatedBytes = () => uploadReservation ? uploadReservation.bytes - allocatedBytes(uploadReservation) : 0;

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
        const isShared = sharedImage(digest)?.info.ino === image.entry.ino;
        using lock = isShared ? await tryShared(digest) : undefined;
        if (isShared && (!lock || currentImage(digest)?.entry !== image.entry || !idle(digest, image.entry))) continue;
        const { entry, allocated } = image;
        images.delete(digest);
        try {
          await rm(entry.path, { force: true });
          const left = isShared ? sharedImage(digest) : undefined;
          if (left?.info.ino === entry.ino && left.info.nlink === 1n) unlinkSync(left.path);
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

  /** Raise what the upload may occupy in all to `bytes`, after removing idle images that are in the way. */
  async function claim(upload: UploadReservation, bytes: number, signal: AbortSignal) {
    const room = () => stagingRoom(0, allocatedBytes(upload));
    await reclaim(() => bytes <= room(), signal);
    if (bytes > room()) throw new StagingRefused(`Root staging needs ${bytes} bytes of disk space, with ${room()} available after reclamation`);
    // No await separates the reading from the promise, so no work disk can take the same space.
    upload.bytes = bytes;
    uploadReservation = upload;
  }

  /** One root is staged at a time, in a directory that goes with it. */
  async function staged<T>(rdmaPinnedMiB: number, work: (upload: UploadReservation, prepare: () => Promise<void>) => Promise<T>): Promise<T | string> {
    if (preparing) return "This provider is already preparing a root";
    const finished = Promise.withResolvers<void>();
    preparing = finished.promise;
    pinnedMiB = rdmaPinnedMiB;
    let stagingOwner: StoredFile | undefined;
    const upload: UploadReservation = { bytes: 0, files: [] };
    try {
      return await work(upload, async () => {
        await mkdir(staging, { mode: 0o700 });
        const stageInfo = await lstat(staging, { bigint: true });
        if (!stageInfo.isDirectory() || stageInfo.dev !== filesystem) throw new Error(`The upload directory ${staging} is not on its store's filesystem`);
        stagingOwner = { path: staging, ino: stageInfo.ino };
      });
    } catch (error) {
      if (error instanceof StagingRefused || error instanceof WorkDiskRefused) return error.message;
      throw error;
    } finally {
      try {
        if (stagingOwner && ownedFile(stagingOwner, true)) {
          for (const file of upload.files) {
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

  async function builderDisk(signal: AbortSignal) {
    const builder = workDisks ?? await openWorkDisks(native.workDiskDir ?? defaultWorkDiskDirectory(), {
      pendingBytes: on => on === filesystem ? unallocatedBytes() : 0,
    });
    return builder.allocate(builderWorkDiskMiB, signal);
  }

  /** Build the image of a staged archive and drop the archive. */
  async function build(upload: UploadReservation, archive: UploadFile, root: GuestRoot, workDisk: WorkDisk | undefined, signal: AbortSignal) {
    if (root.imageBytes > diskBytes()) throw new Error("Root image no longer fits above the provider's disk floor");
    const image = join(staging, "root.img");
    const output = await openUploadFile(image, root.imageBytes);
    let buildMs;
    try { buildMs = await buildFleetRoot(archive.path, output.file, image, root, { ...native, signal, ...(workDisk && { workDisk }) }); }
    finally { await output.file.close(); }
    await rm(archive.path);
    upload.bytes = root.imageBytes;
    upload.files = [output.owned];
    return { result: output.owned, buildMs };
  }

  function publish(digest: Sha256, result: UploadFile, built: NonNullable<RootEntry["built"]>) {
    const published = join(directory, digest);
    renameSync(result.path, published);
    uploadReservation = undefined;
    const previous = images.get(digest);
    if (previous) stored -= previous.bytes;
    images.set(digest, { path: published, ino: result.ino, bytes: result.bytes, users: 0, built });
    stored += result.bytes;
  }

  async function stage(root: GuestRoot, job: JobId, member: ProviderId, signal: AbortSignal,
    imageOnly: boolean, rdmaPinnedMiB: number, transfer: JobTransfer, receive: ReceiveRoot): Promise<Staged | string> {
    if (preparing) return "This provider is already preparing a root";
    const required = root.imageBytes + (imageOnly ? 0 : root.archiveBytes);
    const free = stagingBytes();
    if (required > free) return `Root staging needs ${required} bytes of disk space, with ${free} available within the cache cap and disk floor`;

    return staged(rdmaPinnedMiB, async (upload, prepare): Promise<Staged> => {
      signal.throwIfAborted();
      await claim(upload, required, signal);
      const workDisk = imageOnly ? undefined : await builderDisk(signal);
      await using _workDisk = workDisk && { [Symbol.asyncDispose]: () => releaseWorkDisk(workDisk) };
      signal.throwIfAborted();
      await prepare();
      signal.throwIfAborted();
      const started = performance.now();
      const incoming = await openUploadFile(join(staging, imageOnly ? "root.img" : "root.tar"), imageOnly ? root.imageBytes : root.archiveBytes);
      let refused;
      try { refused = await receive(incoming.file); }
      finally { await incoming.file.close(); }
      pinnedMiB = 0;
      if (refused) return refused;
      if (ownedFile(incoming.owned)?.size !== BigInt(incoming.owned.bytes)) throw new RootArchiveError("The received root file changed during staging.");
      const transferMs = Math.round(performance.now() - started);
      const { result, buildMs } = imageOnly ? { result: incoming.owned, buildMs: 0 } : await build(upload, incoming.owned, root, workDisk, signal);
      if (ownedFile(result)?.size !== BigInt(root.imageBytes)) throw new RootArchiveError("The built root image changed before publication.");
      signal.throwIfAborted();
      publish(root.sha256, result, { job, member, ms: buildMs, transfer, reservedUntil: performance.now() + stagingOwnerMs });
      return { transferMs, buildMs };
    });
  }

  /** Download an image's layers, a few at a time. The first failure stops the others. */
  async function downloadLayers(root: GuestImageRoot, upload: UploadReservation, prepare: () => Promise<void>, signal: AbortSignal) {
    const failed = new AbortController();
    const registry = openRegistryImage(root, { signal: AbortSignal.any([signal, failed.signal]), ...(registryFetch && { fetch: registryFetch }) });
    const image = await registry.read(guestArchitecture(process.arch));
    const layers = new Map<Sha256, RegistryLayer>(image.layers.map(layer => [layer.sha256, layer]));
    const bytes = [...layers.values()].reduce((sum, layer) => sum + layer.bytes, 0);
    await claim(upload, bytes, signal);
    await prepare();
    const queue = [...layers.values()];
    let failure: { error: unknown } | undefined;
    await Promise.all(Array.from({ length: layerDownloads }, async () => {
      for (let layer = queue.shift(); layer && !failure; layer = queue.shift()) {
        try {
          const { file } = await openUploadFile(join(staging, layer.sha256), layer.bytes);
          try { await registry.download(layer, file); }
          finally { await file.close(); }
        } catch (error) {
          failure ??= { error };
          failed.abort();
        }
      }
    }));
    signal.throwIfAborted();
    if (failure) throw failure.error;
    return { image, bytes };
  }

  async function stageImage(root: GuestImageRoot, job: JobId, member: ProviderId, signal: AbortSignal): Promise<GuestImageFetch | string> {
    return staged(0, async (upload, prepare): Promise<GuestImageFetch> => {
      const reserved = () => ({ job, member, reservedUntil: performance.now() + stagingOwnerMs });
      // A provider that needs an image another one on this machine is fetching waits for it here.
      let lock: Disposable | undefined;
      while (shared !== undefined && !(lock = await tryShared(root.sha256))) await sleep(200, undefined, { signal });
      using _lock = lock;
      if (await adopt(root.sha256, reserved())) return { from: "machine", bytes: 0, transferMs: 0, buildMs: 0 };

      const started = performance.now();
      const { image, bytes } = await downloadLayers(root, upload, prepare, signal);
      const transferMs = Math.round(performance.now() - started);
      const building = performance.now();
      const flat = await flattenLayers(image.layers.map(layer => ({ path: join(staging, layer.sha256), compression: layer.compression, diffId: layer.diffId })),
        { signal, workingDir: image.cwd, maxBytes: stagingBytes() });
      await claim(upload, bytes + flat.archiveBytes + flat.imageBytes, signal);
      const layers = [...upload.files];
      const { file, owned: archive } = await openUploadFile(join(staging, "root.tar"), flat.archiveBytes);
      let archived;
      try { archived = await flat.write(file, signal); }
      finally { await file.close(); }
      for (const layer of layers) unlinkSync(layer.path);
      upload.bytes = flat.archiveBytes + flat.imageBytes;
      upload.files = [archive];
      const workDisk = await builderDisk(signal);
      await using _workDisk = { [Symbol.asyncDispose]: () => releaseWorkDisk(workDisk) };
      const { result } = await build(upload, archive, archived, workDisk, signal);
      if (ownedFile(result)?.size !== BigInt(archived.imageBytes)) throw new RootArchiveError("The built root image changed before publication.");
      signal.throwIfAborted();
      if (shared !== undefined) {
        // Whatever is there failed the checks in adopt. The lock makes it this provider's to replace.
        await rm(join(shared, root.sha256), { force: true });
        await link(result.path, join(shared, root.sha256));
      }
      const buildMs = Math.round(performance.now() - building);
      publish(root.sha256, result, { ...reserved(), ms: buildMs });
      log?.(`fabric: fetched ${root.image}@sha256:${root.sha256}: ${bytes} bytes in ${transferMs} ms, built in ${buildMs} ms`);
      return { from: "registry", bytes, transferMs, buildMs };
    });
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
      const receipt: GuestRootImage["receipt"] = built?.ms !== undefined
        ? { sha256, cache: "miss", buildMs: built.ms }
        : { sha256, cache: "hit" };
      if (built) found.used = true;
      found.users++;
      // The oldest idle images are considered first.
      images.delete(sha256);
      images.set(sha256, found);
      let released = false;
      return { image: found.path, receipt, ...(built?.transfer && { transfer: built.transfer }), async [Symbol.asyncDispose]() {
        if (released) return;
        released = true;
        found.users--;
      } };
    },
    stageImage,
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
