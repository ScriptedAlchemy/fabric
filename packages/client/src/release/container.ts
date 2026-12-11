import { createRequire, isBuiltin } from "node:module";
import { join } from "node:path";
import { compileFunction } from "node:vm";
import type { ModuleFederationRuntimePlugin } from "@module-federation/runtime";
import type { Sha256 } from "@fabric/contract";
import { stampPath } from "./bytes.ts";
import { manifestPathFor, readReleaseFile, recheckExecutables } from "./cache.ts";
import type { CachedRelease } from "./cache.ts";
import { ReleaseRefused } from "./refusal.ts";

const nodeRequire = createRequire(import.meta.url);

// Below a character device, so no file can ever exist under it. The container's
// Node chunk loader reads `join(__dirname, chunk)` from disk when that file
// exists; with this directory it never does, and every chunk is requested
// through the runtime's fetch hook, where the gate below answers it.
const NO_DIRECTORY = "/dev/null";

interface Containers {
  readonly releases: Map<Sha256, Map<string, CachedRelease>>;
  readonly entries: Map<Sha256, Promise<unknown>>;
}

// Module Federation keeps one runtime instance per container name in each
// process, so every gate in the process shares one container per release.
const containersKey = Symbol.for("fabric.release.containers");
function containers(): Containers {
  const global = globalThis as typeof globalThis & { [containersKey]?: Containers };
  global[containersKey] ??= { releases: new Map(), entries: new Map() };
  return global[containersKey];
}

export function registerRelease(release: CachedRelease): void {
  const releases = containers().releases;
  let copies = releases.get(release.digest);
  if (copies === undefined) {
    copies = new Map();
    releases.set(release.digest, copies);
  }
  copies.set(release.manifestUrl, release);
}

function unverified(path: string, message: string): ReleaseRefused {
  return new ReleaseRefused("unverified-load", { path, message });
}

function releaseRequire(release: CachedRelease): (specifier: string) => unknown {
  return (specifier) => {
    if (isBuiltin(specifier)) return nodeRequire(specifier);
    throw unverified(specifier, `Release ${release.name} may require only Node built-in modules`);
  };
}

/** Bytes of one file of an adopted release, read from its verified cache. */
async function verifiedChunk(digest: Sha256, url: string): Promise<Response> {
  const copies = containers().releases.get(digest);
  const parsed = new URL(url);
  // The Node chunk loader represents file: entries as https://file URLs.
  // Only their admitted cache path is used; this hook never reads that origin.
  const pathname = decodeURIComponent(parsed.pathname);
  const available = [...(copies?.values() ?? [])];
  const requested = available.find(release => pathname.startsWith(decodeURIComponent(new URL(".", release.manifestUrl).pathname)));
  if (requested === undefined) throw unverified(url, "The release container asked for a file outside its verified cache");
  const root = decodeURIComponent(new URL(".", requested.manifestUrl).pathname);
  const relative = manifestPathFor(requested, pathname.slice(root.length));
  // Prefer the cache named by the container. Other owners of this exact digest
  // can supply a verified copy when that consumer has removed its cache.
  const candidates = [requested, ...available.filter(release => release !== requested)];
  for (const release of candidates) {
    try {
      return new Response(Buffer.from(await readReleaseFile(release, relative)));
    } catch (error) {
      if (error instanceof ReleaseRefused) {
        if (error.kind !== "unverified-load") throw error;
      } else if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw unverified(relative, `${relative} could not be read from the verified cache`);
      }
    }
  }
  throw unverified(url, "The release file is missing from every admitted cache");
}

/**
 * The plugin a release's own runtime instance runs with. That instance loads
 * the container's chunks and shared modules, and any remote it names; each
 * request is answered from the verified cache or refused, never sent on.
 */
export function containerGate(digest: Sha256): ModuleFederationRuntimePlugin {
  return {
    name: "fabric_release_gate",
    fetch(url) {
      return verifiedChunk(digest, url);
    },
    loadEntry({ remoteInfo }) {
      throw unverified(remoteInfo.entry, "A release cannot load another remote");
    },
  };
}

/**
 * Runs the verified container entry of a release once per process. The entry
 * gets Node built-ins only, no dynamic import, and a directory with no files,
 * so the chunks it loads later all come through containerGate().
 */
export function loadContainer(release: CachedRelease, entryFile: string): Promise<unknown> {
  const state = containers();
  const existing = state.entries.get(release.digest);
  if (existing !== undefined) return existing;
  const loading = (async () => {
    await recheckExecutables(release);
    const relative = manifestPathFor(release, entryFile);
    const code = Buffer.from(await readReleaseFile(release, relative)).toString("utf8");
    const run = compileFunction(code, ["exports", "require", "module", "__filename", "__dirname"], {
      filename: join(release.directory, stampPath(relative, release.digest)),
    });
    const module = { exports: {} as unknown };
    const directory = join(NO_DIRECTORY, release.name);
    run.call(module.exports, module.exports, releaseRequire(release), module, join(directory, entryFile), directory);
    return module.exports;
  })();
  state.entries.set(release.digest, loading);
  loading.catch(() => state.entries.delete(release.digest));
  return loading;
}
