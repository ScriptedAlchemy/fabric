import { rootRdmaOfferAt } from "./root-rdma.ts";
import type { RootRdmaOffer } from "./root-rdma.ts";
import { sha256At } from "./identifiers.ts";
import type { ParseResult, Sha256 } from "./types.ts";
import { arrayAt, checkJsonData, child, fail, jsonParser, numberAt, ok, onlyFields, recordAt } from "./validation.ts";

/** Content and the two file sizes needed to stage an archive and build its image. */
export interface GuestRoot {
  readonly sha256: Sha256;
  readonly archiveBytes: number;
  readonly imageBytes: number;
}

export interface GuestRootOffer {
  readonly cached: readonly Sha256[];
  /** Bytes available for the archive and the complete image together. */
  readonly stagingBytes: number;
  readonly rdma?: RootRdmaOffer;
}

export const guestRootOfferHeader = "x-fabric-root-offer";
export const guestRootBuilder = { cpus: 2, memoryMiB: 2048 } as const;
export const guestRootHeader = "x-fabric-root";

const bytesAt = (value: unknown, path: string, minimum = 1) =>
  numberAt(value, path, { integer: true, minimum, maximum: Number.MAX_SAFE_INTEGER });

export function guestRootAt(value: unknown, path: string): ParseResult<GuestRoot> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["sha256", "archiveBytes", "imageBytes"], path);
  if (unexpected) return unexpected;
  const sha256 = sha256At(record.value.sha256, child(path, "sha256"));
  if (!sha256.ok) return sha256;
  const archive = bytesAt(record.value.archiveBytes, child(path, "archiveBytes"));
  if (!archive.ok) return archive;
  const image = bytesAt(record.value.imageBytes, child(path, "imageBytes"), archive.value);
  if (!image.ok) return image;
  if (!Number.isSafeInteger(archive.value + image.value)) return fail(path, "invalid-value", "Root staging size is too large.");
  return ok({ sha256: sha256.value, archiveBytes: archive.value, imageBytes: image.value });
}

export function parseGuestRoot(value: unknown): ParseResult<GuestRoot> {
  const data = checkJsonData(value);
  return data.ok ? guestRootAt(data.value, "$") : data;
}
export const parseGuestRootJson = jsonParser(parseGuestRoot);

export function guestRootOfferAt(value: unknown, path: string): ParseResult<GuestRootOffer> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["cached", "stagingBytes", "rdma"], path);
  if (unexpected) return unexpected;
  const staging = bytesAt(record.value.stagingBytes, child(path, "stagingBytes"), 0);
  if (!staging.ok) return staging;
  const list = arrayAt(record.value.cached, child(path, "cached"));
  if (!list.ok) return list;
  const cached: Sha256[] = [];
  for (const [index, value] of list.value.entries()) {
    const sha256 = sha256At(value, child(child(path, "cached"), index));
    if (!sha256.ok) return sha256;
    cached.push(sha256.value);
  }
  const rdma = Object.hasOwn(record.value, "rdma") ? rootRdmaOfferAt(record.value.rdma, child(path, "rdma")) : ok(undefined);
  return rdma.ok ? ok({ cached, stagingBytes: staging.value, ...(rdma.value && { rdma: rdma.value }) }) : rdma;
}
