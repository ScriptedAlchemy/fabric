import { isMountNameChange, mountPathCacheMs } from "@fabric/contract/peer";
import { field, isRecord } from "@fabric/contract/wire";

type Operation = (op: string, args: readonly unknown[]) => Promise<unknown>;
type Entry = { readonly attr: unknown; readonly expires: number };

const maxEntries = 4096;
const unresolved = new Set<unknown>(["ENOENT", "ENOTDIR", "ELOOP"]);
const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
const child = (path: string, name: string) => path === "/" ? `/${name}` : `${path}/${name}`;
const notFound = (path: string) => Object.assign(new Error(`No such file or directory: ${path}`), { code: "ENOENT" });
const isMissing = (error: unknown) => field(error, "code") === "ENOENT";

/** An error the export owner answered with, so the operation is over there too. */
export class OwnerRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Remembers the directories and missing names one mount has asked its export owner about, so resolving a path does not
 * cost a round trip for each component. Files are never remembered: their size and times change with writes, which the
 * owner does not announce.
 *
 * The owner recalls the cache before it acknowledges another mount's change to the names. An entry also expires
 * `mountPathCacheMs` after its request was sent, which bounds how long a change made on the owner's host stays unseen
 * and how long the owner waits for a member that does not answer a recall.
 */
export function createPathCache(run: Operation, now = () => performance.now()) {
  const entries = new Map<string, Entry>();
  // An answer requested before the latest change can describe the names as they were, so it is not remembered.
  let generation = 0;
  let enabled = true;

  function recall() {
    generation++;
    entries.clear();
  }

  function find(path: string) {
    const entry = entries.get(path);
    if (entry && entry.expires <= now()) {
      entries.delete(path);
      return undefined;
    }
    return entry;
  }

  function request() {
    const started = generation, expires = now() + mountPathCacheMs;
    return (path: string, attr: unknown) => {
      if (!enabled || started !== generation) return;
      if (attr !== undefined && (!isRecord(attr) || attr.type !== "dir")) return;
      if (entries.size >= maxEntries) entries.clear();
      entries.set(path, { attr, expires });
    };
  }

  /** Drop the names a change touched, everything below them and the directories that list them. */
  function forget(paths: readonly unknown[]) {
    generation++;
    for (const path of paths) {
      if (typeof path !== "string") continue;
      entries.delete(parent(path));
      for (const known of entries.keys()) if (known === path || known.startsWith(`${path}/`)) entries.delete(known);
    }
  }

  async function getattr(path: string) {
    const known = find(path);
    if (known) {
      if (known.attr === undefined) throw notFound(path);
      return known.attr;
    }
    const remember = request();
    try {
      const attr = await run("getattr", [path]);
      remember(path, attr);
      return attr;
    } catch (error) {
      if (isMissing(error)) remember(path, undefined);
      throw error;
    }
  }

  async function walk(path: string, names: readonly string[]) {
    const walked: unknown[] = [];
    let at = path;
    for (const name of names) {
      const next = child(at, name);
      const known = find(next);
      if (!known) break;
      if (known.attr === undefined) {
        if (!walked.length) throw notFound(next);
        return walked;
      }
      walked.push(known.attr);
      at = next;
    }
    const rest = names.slice(walked.length);
    if (!rest.length) return walked;
    const remember = request();
    try {
      const answered = await run("walk", [at, rest]);
      if (!Array.isArray(answered)) return answered;
      for (const [index, attr] of answered.entries()) {
        at = child(at, String(rest[index]));
        remember(at, attr);
      }
      return [...walked, ...answered];
    } catch (error) {
      if (isMissing(error)) remember(child(at, String(rest[0])), undefined);
      // A walk fails only when its first name does not resolve. Lost access still fails it.
      if (walked.length && unresolved.has(field(error, "code"))) return walked;
      throw error;
    }
  }

  return {
    recall,
    async run(op: string, args: readonly unknown[]) {
      const [path, second] = args;
      if (enabled && op === "getattr" && typeof path === "string") return getattr(path);
      if (enabled && op === "walk" && typeof path === "string" && Array.isArray(second) && second.length > 0 &&
          second.every(name => typeof name === "string")) return walk(path, second);
      if (!isMountNameChange(op)) return run(op, args);
      try { return await run(op, args); }
      catch (error) {
        // The owner can still apply a change this mount stopped waiting for, and it does not recall the mount that asked.
        if (!(error instanceof OwnerRefusal)) enabled = false;
        throw error;
      } finally {
        if (enabled) forget(op === "rename" || op === "link" ? [path, second] : [path]);
        else recall();
      }
    },
  };
}
