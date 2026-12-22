import { rootRdmaOfferAt } from "./root-rdma.ts";
import type { RootRdmaOffer } from "./root-rdma.ts";
import { sha256At } from "./identifiers.ts";
import type { ParseResult, Sha256 } from "./types.ts";
import { arrayAt, checkJsonData, child, fail, jsonParser, literalAt, numberAt, ok, onlyFields, recordAt } from "./validation.ts";

/** Content and the two file sizes needed to stage an archive and build its image. */
export interface GuestRoot {
  readonly sha256: Sha256;
  readonly archiveBytes: number;
  readonly imageBytes: number;
}

/** An image in a registry. Its provider fetches it, so the submitter sends no archive. `sha256` is the digest it is named by. */
export interface GuestImageRoot {
  readonly sha256: Sha256;
  /** Registry and repository, such as docker.io/library/alpine. */
  readonly image: string;
}

export type JobRoot = GuestRoot | GuestImageRoot;
export const isImageRoot = (root: JobRoot): root is GuestImageRoot => "image" in root;

/** What a provider did to prepare an image. `bytes` came over the network: none when its machine had it. */
export interface GuestImageFetch {
  readonly from: "registry" | "peer" | "machine";
  readonly bytes: number;
  readonly transferMs: number;
  readonly buildMs: number;
}

export interface GuestRootOffer {
  readonly cached: readonly Sha256[];
  /** Bytes available for the archive and the complete image together, including reclaimable idle images. */
  readonly stagingBytes: number;
  readonly rdma?: RootRdmaOffer;
}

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

/** A domain name. An address, or a name without a domain such as localhost, is not a public registry. */
const registryName = /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*(?::\d{1,5})?$/;
const repositoryName = /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$/;

function validImageName(name: string) {
  const slash = name.indexOf("/");
  return name.length <= 255 && slash > 0 && registryName.test(name.slice(0, slash)) && repositoryName.test(name.slice(slash + 1));
}

/** The registry image a reference names by digest, such as alpine@sha256:... A tag beside the digest says nothing more. */
export function imageByDigest(reference: string): GuestImageRoot | undefined {
  const [named = "", digest, ...rest] = reference.split("@");
  if (!digest?.startsWith("sha256:") || rest.length) return undefined;
  const sha256 = sha256At(digest.slice(7), "$");
  const path = named.replace(/:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/, "");
  const first = path.split("/")[0]!;
  const image = !path.includes("/") ? `docker.io/library/${path}`
    : !/[.:]/.test(first) && first !== "localhost" ? `docker.io/${path}` : path;
  return sha256.ok && validImageName(image) ? { sha256: sha256.value, image } : undefined;
}

/** A job's root: an archive its submitter sends, or an image its provider fetches. */
export function jobRootAt(value: unknown, path: string): ParseResult<JobRoot> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  if (!Object.hasOwn(record.value, "image")) return guestRootAt(value, path);
  const unexpected = onlyFields(record.value, ["sha256", "image"], path);
  if (unexpected) return unexpected;
  const sha256 = sha256At(record.value.sha256, child(path, "sha256"));
  if (!sha256.ok) return sha256;
  const { image } = record.value;
  if (typeof image !== "string" || !validImageName(image)) {
    return fail(child(path, "image"), "invalid-value", "Expected a registry and repository, such as docker.io/library/alpine.");
  }
  return ok({ sha256: sha256.value, image });
}
export const parseJobRootJson = jsonParser((value): ParseResult<JobRoot> => {
  const data = checkJsonData(value);
  return data.ok ? jobRootAt(data.value, "$") : data;
});

export const parseGuestImageFetchJson = jsonParser((value): ParseResult<GuestImageFetch> => {
  const record = recordAt(value, "$");
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["from", "bytes", "transferMs", "buildMs"], "$");
  if (unexpected) return unexpected;
  const from = literalAt(record.value.from, ["registry", "peer", "machine"] as const, "$.from");
  if (!from.ok) return from;
  const bytes = bytesAt(record.value.bytes, "$.bytes", 0);
  if (!bytes.ok) return bytes;
  const transferMs = bytesAt(record.value.transferMs, "$.transferMs", 0);
  if (!transferMs.ok) return transferMs;
  const buildMs = bytesAt(record.value.buildMs, "$.buildMs", 0);
  return buildMs.ok ? ok({ from: from.value, bytes: bytes.value, transferMs: transferMs.value, buildMs: buildMs.value }) : buildMs;
});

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
