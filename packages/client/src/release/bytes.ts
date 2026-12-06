import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { releaseNameFor } from "@fabric/contract";
import type { Sha256 } from "@fabric/contract";
import { ReleaseRefused } from "./refusal.ts";

// Same width as `fabric_` plus a 64-digit digest, so a cache stamp does not move any other byte.
export const RELEASE_NAME_PLACEHOLDER = `fabric_${"0".repeat(64)}`;

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function replaceAscii(bytes: Uint8Array, from: string, to: string): Uint8Array {
  if (from.length !== to.length) throw new Error("A release name stamp must keep the container name the same length");
  const source = Buffer.from(from);
  const target = Buffer.from(to);
  const out = Buffer.from(bytes);
  let start = 0;
  while (start <= out.length - source.length) {
    const at = out.indexOf(source, start);
    if (at < 0) break;
    target.copy(out, at);
    start = at + target.length;
  }
  return out;
}

export function stampBytes(bytes: Uint8Array, digest: Sha256): Uint8Array {
  return replaceAscii(bytes, RELEASE_NAME_PLACEHOLDER, releaseNameFor(digest));
}

export function normalizeBytes(bytes: Uint8Array, digest: Sha256): Uint8Array {
  return replaceAscii(bytes, releaseNameFor(digest), RELEASE_NAME_PLACEHOLDER);
}

export function stampPath(path: string, digest: Sha256): string {
  return path.split(RELEASE_NAME_PLACEHOLDER).join(releaseNameFor(digest));
}

export function normalizePath(path: string, digest: Sha256): string {
  return path.split(releaseNameFor(digest)).join(RELEASE_NAME_PLACEHOLDER);
}

export function isExecutable(path: string): boolean {
  return path.endsWith(".js") || path.endsWith(".cjs") || path.endsWith(".mjs");
}

export async function releaseFiles(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    const path = relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/");
    // A link would let the sealed bytes differ from what a reader of the directory sees.
    if (!entry.isFile()) throw new ReleaseRefused("invalid-manifest", { path, message: `${path} is not a regular file` });
    if (path === "artifact-manifest.json") continue;
    paths.push(path);
  }
  paths.sort();
  return paths;
}

export function readReleaseBytes(directory: string, path: string): Promise<Uint8Array> {
  return readFile(join(directory, path));
}
