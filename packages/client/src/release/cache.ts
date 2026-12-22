import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, open, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArtifactManifestJson, parsePublisherId, parseSha256, releaseNameFor } from "@fabric/contract";
import type { ArtifactManifest, PublisherId, ReleaseName, Sha256 } from "@fabric/contract";
import {
  isExecutable,
  normalizeBytes,
  normalizePath,
  readReleaseBytes,
  sha256,
  stampBytes,
  stampPath,
} from "./bytes.ts";
import { readFederationManifest } from "./federation-manifest.ts";
import { ReleaseRefused } from "./refusal.ts";
import { field } from "@fabric/contract/wire";
import { untilAbort } from "../abort.ts";

export interface ReleasePin {
  readonly publisher: PublisherId;
  readonly artifactManifest: Sha256;
}

export interface ReleaseFileSource {
  readonly digest: Sha256;
  read(path: string, expectedBytes?: number, signal?: AbortSignal): Promise<Uint8Array>;
}

export interface CachedRelease {
  readonly digest: Sha256;
  readonly name: ReleaseName;
  readonly publisher: PublisherId;
  readonly directory: string;
  readonly source: string | ReleaseFileSource;
  readonly manifest: ArtifactManifest;
  readonly manifestUrl: string;
}

export interface CacheReleaseOptions {
  readonly cache: string;
  readonly pins: readonly ReleasePin[];
  readonly prepare?: (manifest: ArtifactManifest) => void;
  readonly signal?: AbortSignal;
}

interface PlannedFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

const preparations = new Map<string, Promise<CachedRelease>>();

function serializePreparation(directory: string, signal: AbortSignal | undefined, run: () => Promise<CachedRelease>): Promise<CachedRelease> {
  // Each caller still verifies its own pin and contract. Serial preparation
  // lets a follower validate the files its predecessor fetched, rather than
  // transfer them again. Unrelated cache directories and digests do not wait.
  const previous = preparations.get(directory) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => untilAbort(run, signal));
  preparations.set(directory, task);
  const clear = () => { if (preparations.get(directory) === task) preparations.delete(directory); };
  task.then(clear, clear);
  return untilAbort(() => task, signal);
}

const STICKY = 0o1000;

// Anyone who can rename entries in a directory above the cache can swap the
// whole cache after adoption. Only this user and root may own those
// directories, and one others can write needs the sticky bit, as /tmp has.
async function ensureSafeAncestors(path: string): Promise<void> {
  const uid = process.getuid?.();
  let directory = dirname(await realpath(path));
  for (;;) {
    const info = await stat(directory);
    if (info.uid !== uid && info.uid !== 0) {
      throw new Error(`Release cache ${path} is below ${directory}, which another user owns`);
    }
    if (info.mode & 0o022 && !(info.mode & STICKY)) {
      throw new Error(`Release cache ${path} is below ${directory}, which others can write without the sticky bit`);
    }
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

async function ensurePrivate(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
  const info = await stat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) {
    throw new Error(`Release cache ${path} must be an owner-only directory`);
  }
  await ensureSafeAncestors(path);
}

// A file appears under its final name only once all its bytes are on disk:
// it is written and synced under a temporary name, then hard-linked into
// place, which fails rather than replaces when another adopter got there
// first. A crash leaves at most an unused temporary file.
async function writeImmutable(path: string, bytes: Uint8Array): Promise<void> {
  const temporary = `${path}.${randomUUID()}.partial`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, path);
  } catch (error) {
    if (field(error, "code") !== "EEXIST") throw error;
    const existing = await readFile(path);
    if (Buffer.compare(existing, bytes) !== 0) {
      throw new ReleaseRefused("digest-mismatch", { path, message: "Cached release bytes no longer match the sealed file" });
    }
  } finally {
    await unlink(temporary);
  }
}

function pinFor(pins: readonly ReleasePin[], digest: Sha256): ReleasePin {
  const pin = pins.find((item) => item.artifactManifest === digest);
  if (pin === undefined) {
    throw new ReleaseRefused("digest-mismatch", { message: "The artifact manifest digest is not an explicitly trusted release" });
  }
  return pin;
}

export function parsePins(pins: readonly { readonly publisher: string; readonly artifactManifest: string }[]): readonly ReleasePin[] {
  const parsed: ReleasePin[] = [];
  const publishers = new Map<string, PublisherId>();
  for (const [index, pin] of pins.entries()) {
    const publisher = parsePublisherId(pin.publisher);
    if (!publisher.ok) {
      throw new ReleaseRefused("invalid-manifest", { path: `$.pins[${index}].publisher`, message: publisher.error.message });
    }
    const artifactManifest = parseSha256(pin.artifactManifest);
    if (!artifactManifest.ok) {
      throw new ReleaseRefused("invalid-manifest", { path: `$.pins[${index}].artifactManifest`, message: artifactManifest.error.message });
    }
    const previous = publishers.get(artifactManifest.value);
    if (previous !== undefined && previous !== publisher.value) {
      throw new ReleaseRefused("untrusted-publisher", { message: "One artifact digest is pinned to two publishers" });
    }
    publishers.set(artifactManifest.value, publisher.value);
    parsed.push({ publisher: publisher.value, artifactManifest: artifactManifest.value });
  }
  return parsed;
}

async function readSource(source: string | ReleaseFileSource, path: string, expected?: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return typeof source === "string" ? readReleaseBytes(source, path) : source.read(path, expected, signal);
}

async function verifiedSourceFile(source: string | ReleaseFileSource, file: ArtifactManifest["files"][number], signal?: AbortSignal) {
  const bytes = await readSource(source, file.path, file.bytes, signal);
  if (sha256(bytes) !== file.sha256 || bytes.byteLength !== file.bytes) {
    throw new ReleaseRefused("digest-mismatch", { path: file.path, message: `${file.path} does not match the artifact manifest` });
  }
  return bytes;
}

async function cachedFile(release: CachedRelease, file: ArtifactManifest["files"][number]): Promise<Uint8Array | undefined> {
  const cached = await readFile(join(release.directory, stampPath(file.path, release.digest))).catch((error: unknown) => {
    if (field(error, "code") !== "ENOENT") throw error;
    return undefined;
  });
  if (cached === undefined) return;
  const relocatable = isExecutable(file.path) || file.path === "mf-manifest.json";
  const original = relocatable ? normalizeBytes(cached, release.digest) : cached;
  if (original.byteLength !== file.bytes || sha256(original) !== file.sha256) {
    throw new ReleaseRefused("digest-mismatch", { path: file.path, message: "Cached release bytes no longer match the sealed file" });
  }
  return cached;
}

async function prepareExecutable(release: CachedRelease, file: ArtifactManifest["files"][number], planned: PlannedFile[], signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const cached = await cachedFile(release, file);
  if (cached !== undefined) return cached;
  const bytes = stampBytes(await verifiedSourceFile(release.source, file, signal), release.digest);
  signal?.throwIfAborted();
  planned.push({ path: stampPath(file.path, release.digest), bytes });
  return bytes;
}

export async function verifiedManifest(source: string | ReleaseFileSource, options: Pick<CacheReleaseOptions, "pins" | "signal">) {
  const { signal } = options;
  signal?.throwIfAborted();
  if (typeof source !== "string") pinFor(options.pins, source.digest);
  const manifestBytes = await readSource(source, "artifact-manifest.json", undefined, signal);
  const text = new TextDecoder().decode(manifestBytes);
  const digestResult = parseSha256(sha256(manifestBytes));
  if (!digestResult.ok) throw new ReleaseRefused("invalid-manifest", { message: digestResult.error.message });
  const digest = digestResult.value;
  if (typeof source !== "string" && source.digest !== digest) {
    throw new ReleaseRefused("digest-mismatch", { message: "The peer returned a different artifact manifest digest" });
  }
  const pin = pinFor(options.pins, digest);
  const parsed = parseArtifactManifestJson(text);
  if (!parsed.ok) throw new ReleaseRefused("invalid-manifest", { path: parsed.error.path, message: parsed.error.message });
  if (parsed.value.publisher !== pin.publisher) {
    throw new ReleaseRefused("untrusted-publisher", { message: "The release publisher is not the pinned publisher for this digest" });
  }
  return { manifest: parsed.value, digest, manifestBytes };
}

/** Copy the original sealed bytes for another process to adopt with the same pin. */
export async function stageRelease(source: ReleaseFileSource, directory: string, pin: ReleasePin, signal: AbortSignal) {
  const { manifest, manifestBytes } = await verifiedManifest(source, { pins: [pin], signal });
  for (const file of manifest.files) {
    const bytes = await verifiedSourceFile(source, file, signal);
    signal.throwIfAborted();
    const path = join(directory, file.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { flag: "wx", mode: 0o600, signal });
  }
  await writeFile(join(directory, "artifact-manifest.json"), manifestBytes, { flag: "wx", mode: 0o600, signal });
  return manifest;
}

export async function cacheRelease(source: string | ReleaseFileSource, options: CacheReleaseOptions): Promise<CachedRelease> {
  const { signal } = options;
  const { manifest, digest, manifestBytes } = await verifiedManifest(source, options);
  await ensurePrivate(options.cache);
  options.prepare?.(manifest);

  const directory = join(options.cache, digest);
  const release: CachedRelease = {
    digest,
    name: releaseNameFor(digest),
    publisher: manifest.publisher,
    directory,
    source,
    manifest,
    manifestUrl: pathToFileURL(join(directory, "mf-manifest.json")).href,
  };
  return serializePreparation(join(await realpath(options.cache), digest), signal, async () => {
    const planned: PlannedFile[] = [];
    const cachedManifest = await readReleaseFile(release, "artifact-manifest.json", signal).catch((error: unknown) => {
      if (field(error, "code") !== "ENOENT") throw error;
      return undefined;
    });
    if (cachedManifest === undefined) planned.push({ path: "artifact-manifest.json", bytes: manifestBytes });
    const federationFile = manifest.files.find(file => file.path === "mf-manifest.json");
    if (federationFile === undefined) {
      throw new ReleaseRefused("invalid-manifest", { path: "mf-manifest.json", message: "The federation manifest is missing from the artifact manifest" });
    }
    const federationBytes = await prepareExecutable(release, federationFile, planned, signal);
    const federation = readFederationManifest(normalizeBytes(federationBytes, digest));
    if (federation === undefined) {
      throw new ReleaseRefused("invalid-manifest", { path: "mf-manifest.json", message: "mf-manifest.json is not a Module Federation manifest" });
    }
    const listed = new Set(manifest.files.map((file) => file.path));
    for (const capability of Object.values(manifest.capabilities)) {
      if (capability === undefined) continue;
      if (!federation.exposes.some((expose) => expose.path === capability.expose)) {
        throw new ReleaseRefused("missing-expose", {
          path: capability.expose,
          message: `${capability.expose} is claimed by the artifact manifest and missing from the federation manifest`,
        });
      }
    }
    for (const script of [...federation.exposes.flatMap((expose) => expose.scripts), ...federation.sharedScripts]) {
      if (!listed.has(script) && ![...listed].some((path) => path.endsWith(`/${script}`))) {
        throw new ReleaseRefused("invalid-manifest", {
          path: script,
          message: "A federation chunk is missing from the artifact manifest",
        });
      }
    }

    for (const file of manifest.files) {
      if (isExecutable(file.path)) await prepareExecutable(release, file, planned, signal);
    }

    signal?.throwIfAborted();
    await ensurePrivate(directory);
    for (const file of planned) {
      signal?.throwIfAborted();
      await mkdir(dirname(join(directory, file.path)), { recursive: true, mode: 0o700 });
      signal?.throwIfAborted();
      await writeImmutable(join(directory, file.path), file.bytes);
    }
    return release;
  });
}

export async function readReleaseFile(release: CachedRelease, manifestPath: string, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (manifestPath === "artifact-manifest.json") {
    const bytes = await readFile(join(release.directory, manifestPath));
    if (sha256(bytes) !== release.digest) {
      throw new ReleaseRefused("digest-mismatch", { path: manifestPath, message: "The cached artifact manifest changed" });
    }
    return bytes;
  }
  const entry = release.manifest.files.find((file) => file.path === manifestPath);
  if (entry === undefined) {
    throw new ReleaseRefused("invalid-manifest", { path: manifestPath, message: "The artifact manifest does not list this file" });
  }
  const cachedPath = join(release.directory, stampPath(manifestPath, release.digest));
  const cached = await cachedFile(release, entry);
  const relocatable = isExecutable(manifestPath) || manifestPath === "mf-manifest.json";
  if (cached !== undefined) return cached;
  // Adoption caches every executable, so a missing one was removed afterwards.
  if (isExecutable(manifestPath)) {
    throw new ReleaseRefused("unverified-load", { path: manifestPath, message: `${manifestPath} is missing from the verified cache` });
  }
  const sourceBytes = await verifiedSourceFile(release.source, entry, signal);
  const stamped = relocatable ? stampBytes(sourceBytes, release.digest) : sourceBytes;
  await mkdir(dirname(cachedPath), { recursive: true, mode: 0o700 });
  await writeImmutable(cachedPath, stamped);
  return stamped;
}

export async function recheckExecutables(release: CachedRelease): Promise<void> {
  for (const file of release.manifest.files) {
    if (!isExecutable(file.path)) continue;
    const cached = await readFile(join(release.directory, stampPath(file.path, release.digest))).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new ReleaseRefused("unverified-load", { path: file.path, message: `${file.path} is missing from the verified cache` });
      }
      throw error;
    });
    if (sha256(normalizeBytes(cached, release.digest)) !== file.sha256) {
      throw new ReleaseRefused("digest-mismatch", { path: file.path, message: `${file.path} changed after it was cached` });
    }
  }
}

export function releaseRoot(release: CachedRelease): string {
  return release.directory.endsWith(sep) ? release.directory : `${release.directory}${sep}`;
}

export function manifestPathFor(release: CachedRelease, cachedRelative: string): string {
  return normalizePath(cachedRelative, release.digest);
}
