import { createWriteStream, statfsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage } from "node:http";
import { parseSha256 } from "@fabric/contract";
import type { GuestReceipt, GuestRoot, GuestRootOffer, JobId, ProviderId, Sha256 } from "@fabric/contract";
import { buildFleetRoot, RootArchiveError } from "@fabric/guest/root-image";

const GiB = 2 ** 30;
const stagingCap = 64 * GiB;
const diskFloor = 10 * GiB;

export interface GuestRootImage {
  image: string;
  receipt: NonNullable<GuestReceipt["root"]>;
}

/** One enrolled provider owns this directory under its exclusively bound FABRIC_HOME. */
export async function openGuestRoots(directory: string, native: Omit<Parameters<typeof buildFleetRoot>[3], "signal">,
  { cap = stagingCap, floor = diskFloor } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = join(directory, ".upload");
  await rm(staging, { recursive: true, force: true });
  const images = new Map<Sha256, { bytes: number; built?: { job: JobId; member: ProviderId; ms: number } }>();
  for (const name of await readdir(directory)) {
    const digest = parseSha256(name);
    if (!digest.ok) continue;
    const info = await stat(join(directory, name));
    if (info.isFile()) images.set(digest.value, { bytes: info.size });
  }
  let stored = [...images.values()].reduce((sum, image) => sum + image.bytes, 0);
  let preparing = false;

  function freeBytes() {
    const { bavail, bsize } = statfsSync(directory);
    return Math.max(0, Math.min(cap - stored, bavail * bsize - floor));
  }

  return {
    offer(): GuestRootOffer {
      return { cached: [...images.keys()], stagingBytes: preparing ? 0 : freeBytes() };
    },
    acquire(sha256: Sha256, job: JobId, member: ProviderId): GuestRootImage | undefined {
      const found = images.get(sha256);
      if (!found) return;
      const built = found.built;
      const receipt: GuestRootImage["receipt"] = built?.job === job && built.member === member
        ? { sha256, cache: "miss", buildMs: built.ms }
        : { sha256, cache: "hit" };
      return { image: join(directory, sha256), receipt };
    },
    async stage(request: IncomingMessage, root: GuestRoot, job: JobId, member: ProviderId, signal: AbortSignal,
      accept: () => void) {
      if (preparing) return "This provider is already preparing a root";
      const required = root.archiveBytes + root.imageBytes;
      const free = freeBytes();
      if (required > free) return `Root staging needs ${required} bytes of disk space, with ${free} available within the cache cap and disk floor`;

      preparing = true;
      try {
        await mkdir(staging, { mode: 0o700 });
        signal.throwIfAborted();
        const archive = join(staging, "root.tar");
        const image = join(staging, "root.img");
        const started = performance.now();
        accept();
        const output = createWriteStream(archive, { flags: "wx", mode: 0o600, highWaterMark: 1024 * 1024 });
        await pipeline(request, output, { signal });
        if (!request.complete || output.bytesWritten !== root.archiveBytes) throw new RootArchiveError("The root archive upload is incomplete.");
        const transferMs = Math.round(performance.now() - started);
        // The declared image space was reserved before receiving the archive. Recheck after
        // streaming in case an unrelated process consumed space in the meantime.
        const { bavail, bsize } = statfsSync(directory);
        if (root.imageBytes > bavail * bsize - floor) throw new Error("Root image no longer fits above the provider's disk floor");
        const buildMs = await buildFleetRoot(archive, image, root, { ...native, signal });
        signal.throwIfAborted();
        await rm(archive);
        await rename(image, join(directory, root.sha256));
        images.set(root.sha256, { bytes: root.imageBytes, built: { job, member, ms: buildMs } });
        stored += root.imageBytes;
        return { transferMs, buildMs };
      } finally {
        try { await rm(staging, { recursive: true, force: true }); }
        finally { preparing = false; }
      }
    },
  };
}

export type GuestRoots = Awaited<ReturnType<typeof openGuestRoots>>;
