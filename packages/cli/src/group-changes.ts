import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeJsonText, parseSha256, parseWorkspaceChanges } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";
import type { WorkspaceEntry } from "./group-root.ts";

export const bundleNames = [".fabric-changes.json", ".fabric-changes.bin"] as const;

interface WorkspaceChange {
  path: string;
  before: WorkspaceEntry | null;
  after: WorkspaceEntry | null;
}

function entry(value: unknown): WorkspaceEntry | null {
  if (value === null) return null;
  if (isRecord(value)) {
    const { kind, mode, size, target } = value;
    const count = Object.keys(value).length;
    if (kind === "symlink" && count === 2 && typeof target === "string" && target &&
        !/[\0\uD800-\uDFFF]/u.test(target) && Buffer.byteLength(target) < 4096) return { kind, target };
    if (typeof mode === "number" && Number.isInteger(mode) && mode >= 0 && mode <= 0o1777) {
      if (kind === "directory" && count === 2) return { kind, mode };
      if (kind === "file" && count === 4 && typeof size === "number" && Number.isSafeInteger(size) && size >= 0) {
        const hash = parseSha256(value.sha256);
        if (hash.ok) return { kind, mode, size, sha256: hash.value };
      }
    }
  }
  throw new Error("Invalid workspace change entry.");
}

function selected(path: string, selectors: ReadonlySet<string>) {
  for (let current = path; current !== "."; current = dirname(current)) {
    if (selectors.has(current)) return true;
  }
  return false;
}

const readOnly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export async function verifyGroupChanges(directory: string, selectors: readonly string[],
  baseline: ReadonlyMap<string, WorkspaceEntry>, signal: AbortSignal) {
  signal.throwIfAborted();
  await using manifest = await open(join(directory, bundleNames[0]), readOnly);
  const info = await manifest.stat();
  if (!info.isFile() || info.size > 16 << 20) throw new Error("Expected a workspace change manifest of at most 16 MiB.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await manifest.readFile({ signal }));
  const parsed = decodeJsonText(text, { maxNodes: 2_000_000 });
  if (!parsed.ok || !Array.isArray(parsed.value)) throw new Error("Invalid workspace change manifest.");
  for (const selector of selectors) {
    for (let parent = dirname(selector); parent !== "."; parent = dirname(parent)) {
      const ancestor = baseline.get(parent);
      if (ancestor && ancestor.kind !== "directory") throw new Error(`Non-directory ancestor ${parent} of ${selector}.`);
    }
  }
  const scope = new Set(selectors);
  const changes: WorkspaceChange[] = [];
  const final = new Map(baseline);
  let previous = Buffer.alloc(0);
  for (const record of parsed.value) {
    if (!isRecord(record) || Object.keys(record).length !== 3 || typeof record.path !== "string" ||
        !parseWorkspaceChanges([record.path]).ok || !selected(record.path, scope)) throw new Error("Invalid or unselected change path.");
    const path = record.path;
    const key = Buffer.from(path);
    if (Buffer.compare(previous, key) >= 0) throw new Error("Workspace changes must be unique and in UTF-8 path order.");
    previous = key;
    const before = entry(record.before), after = entry(record.after);
    if (!isDeepStrictEqual(before, baseline.get(path) ?? null)) throw new Error(`Wrong workspace baseline for ${path}.`);
    if (isDeepStrictEqual(before, after)) throw new Error(`Redundant change for ${path}.`);
    if (after) final.set(path, after);
    else final.delete(path);
    changes.push({ path, before, after });
  }
  for (const path of final.keys()) {
    const parent = dirname(path);
    if (parent !== "." && !scope.has(path) && final.get(parent)?.kind !== "directory") {
      throw new Error(`Missing directory for workspace entry ${path}.`);
    }
  }
  await using blob = await open(join(directory, bundleNames[1]), readOnly);
  const stat = await blob.stat();
  if (!stat.isFile()) throw new Error("Expected a workspace change file.");
  let offset = 0;
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (const { path, before, after } of changes) {
    if (after?.kind !== "file") continue;
    if (before?.kind === "file" && before.sha256 === after.sha256) {
      if (before.size !== after.size) throw new Error(`Inconsistent workspace file size for ${path}.`);
      continue;
    }
    const hash = createHash("sha256");
    for (let left = after.size; left > 0;) {
      signal.throwIfAborted();
      const { bytesRead } = await blob.read(buffer, 0, Math.min(left, buffer.length), offset);
      if (!bytesRead) throw new Error(`Truncated change bytes for ${path}.`);
      hash.update(buffer.subarray(0, bytesRead));
      left -= bytesRead;
      offset += bytesRead;
    }
    if (hash.digest("hex") !== after.sha256) throw new Error(`Wrong change digest for ${path}.`);
  }
  if (offset !== stat.size) throw new Error("Unexpected extra workspace change bytes.");
  return changes;
}
