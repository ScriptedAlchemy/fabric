import { createHash, randomUUID } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
import { link, mkdir, open, readFile, rename, rm, utimes } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isImageRoot, parseJobRootJson, parseSha256 } from "@fabric/contract";
import type { GuestImageRoot, ProviderId, Sha256 } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import { abortable } from "@fabric/guest/abort";
import { declaredLinks, sharesIpv4Subnet } from "@fabric/contract/transports";
import type { LinkInterface } from "@fabric/contract/transports";
import { errorMessage, field } from "@fabric/contract/wire";
import { namedFiles, openRegistryImage, writeVerified } from "./image-registry.ts";
import type { DocumentCache, ImageFile, Patience } from "./image-registry.ts";
import { processEnded, readNames, startOf, unlink } from "./machine-images.ts";
import type { IdleFile } from "./machine-images.ts";
import { membershipResponse } from "./membership-service.ts";

/** The disk has no room for an image's files now. */
export class ImageSpaceError extends Error {}

const GiB = 2 ** 30, MiB = 2 ** 20;
/** What this machine keeps for later. A layer beyond it is still used by the job that needs it. */
export const layerCap = 16 * GiB;
/**
 * The downloads one provider runs from registries at once, its own and those for others. A home router fails under many
 * new connections, and one slow registry must leave places for the others. Of these, `forOthers` may go to downloads
 * that other providers ask for, so that they cannot keep this provider's own jobs waiting.
 */
const registryDownloads = { perRegistry: 3, total: 6, forOthers: { perRegistry: 2, total: 3 } };
export const imageFilePath = "/v1/guest-images/";
/** How much of a layer has arrived at the provider that fetches it, beside the 202 that asks its caller to wait. */
const receivedHeader = "fabric-image-received";

export interface LayerTiming {
  /** How long to look for a provider that already has an image, without hearing of one. */
  readonly searchMs: number;
  /** How long a request waits for a download before its caller has to ask again, which shows both that the other is there. */
  readonly holdMs: number;
  /** How long the other providers together may take for an image without a new byte of it arriving here or at one of them. */
  readonly silenceMs: number;
  /** How long another provider may take for one file: this, and a second for each `peerBytesPerSecond` in it. */
  readonly peerMs: number;
  readonly peerBytesPerSecond: number;
  /** How long a download for others goes on when nobody asks for it any more. */
  readonly abandonedMs: number;
  readonly registry?: Patience;
}
const defaultTiming: LayerTiming = { searchMs: 3_000, holdMs: 4_000, silenceMs: 10_000, peerMs: 90_000, peerBytesPerSecond: MiB, abandonedMs: 10_000 };

/** Another provider on this one's network. `request` carries this provider's guest-jobs grant for the other. */
export interface ImagePeer {
  readonly id: ProviderId;
  request(path: string, signal: AbortSignal): Promise<IncomingMessage>;
}

export interface ImagePeers {
  /** The order is the same seen from every provider, so all of them turn to one for what nobody has. */
  readonly before: readonly ImagePeer[];
  readonly after: readonly ImagePeer[];
}

export interface ImageLayerStoreOptions {
  /** Bytes that may still be written above the disk floor and what others have been promised. */
  readonly room: () => number;
  readonly fetch?: typeof globalThis.fetch;
  readonly network?: (signal: AbortSignal) => Promise<ImagePeers>;
  readonly log?: (message: string) => void;
  readonly timing?: Partial<LayerTiming>;
}

const tailnet = ({ address }: LinkInterface) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address);

/**
 * The other providers on this one's local networks, around its own place among them. The fastest declared link comes
 * first and the ID decides between equals, both from the membership list, so every provider finds the same order. A
 * tailnet does not count: it can lead across the internet.
 */
export function imagePeers(self: { id: ProviderId; links: readonly LinkInterface[] }, providers: readonly ProviderAddress[],
  request: (target: ProviderAddress, path: string, signal: AbortSignal) => Promise<IncomingMessage>): ImagePeers {
  const local = self.links.filter(link => !tailnet(link));
  const speed = (links: readonly LinkInterface[]) => Math.max(0, ...links.filter(link => !tailnet(link)).map(link => link.mbps ?? 0));
  const own = speed(local);
  const near = providers.filter(peer => peer.id !== self.id && declaredLinks(peer).some(link => !tailnet(link) &&
    local.some(own => sharesIpv4Subnet(own, link.address, Math.max(own.prefix, link.prefix)))))
    .map(peer => ({ peer, speed: speed(declaredLinks(peer)) }))
    .sort((a, b) => b.speed - a.speed || (a.peer.id < b.peer.id ? -1 : 1));
  const first = near.filter(({ peer, speed }) => speed > own || speed === own && peer.id < self.id);
  const usable = ({ peer }: { peer: ProviderAddress }): ImagePeer => ({ id: peer.id, request: (path, signal) => request(peer, path, signal) });
  return { before: first.map(usable), after: near.slice(first.length).map(usable) };
}

/**
 * The time that an image's neighbours have together without a new byte of it. The clock stands while nobody waits for
 * one, and any layer's bytes start it again, because a neighbour downloads only a few layers at a time.
 */
function quietTime(ms: number) {
  const over = new AbortController();
  let left = ms, waiting = 0, since = 0, timer: NodeJS.Timeout | undefined;
  const start = () => {
    since = performance.now();
    timer = setTimeout(() => over.abort(new Error("The other providers sent nothing new for too long")), left);
  };
  const stop = () => {
    clearTimeout(timer);
    left -= performance.now() - since;
  };
  return {
    signal: over.signal,
    heard() {
      stop();
      left = ms;
      if (waiting) start();
    },
    wait(): Disposable {
      if (!waiting++) start();
      return { [Symbol.dispose]() { if (!--waiting) stop(); } };
    },
  };
}
type QuietTime = ReturnType<typeof quietTime>;

/** Where the bytes of an image came from. */
export interface ImageTraffic { registry: number; peer: number }

/** Runs work in turn, a few at once for each key and in all. Work that is cancelled while it waits leaves at once. */
function limiter({ forOthers, ...all }: typeof registryDownloads) {
  type Work = { key: string; other: boolean; start(): void };
  const running = new Set<Work>(), waiting: Work[] = [];
  const fits = ({ key }: Work, { perRegistry, total }: typeof forOthers, busy: readonly Work[]) =>
    busy.length < total && busy.filter(work => work.key === key).length < perRegistry;
  const startNext = () => {
    for (const work of [...waiting]) {
      if (!fits(work, all, [...running]) || work.other && !fits(work, forOthers, [...running].filter(({ other }) => other))) continue;
      waiting.splice(waiting.indexOf(work), 1);
      running.add(work);
      work.start();
    }
  };
  return async <T>(key: string, other: boolean, signal: AbortSignal, work: () => Promise<T>) => {
    signal.throwIfAborted();
    const turn = Promise.withResolvers<void>();
    const entry: Work = { key, other, start: turn.resolve };
    const leave = () => {
      const index = waiting.indexOf(entry);
      if (index < 0) return;
      waiting.splice(index, 1);
      turn.reject(signal.reason);
    };
    signal.addEventListener("abort", leave, { once: true });
    waiting.push(entry);
    startNext();
    try {
      await turn.promise;
      return await work();
    } finally {
      signal.removeEventListener("abort", leave);
      if (running.delete(entry)) startNext();
    }
  };
}

/** An unfinished download that its provider left, by its name. */
function abandoned(name: string) {
  const [, pid, started] = /^\.(\d+)\.([a-z0-9]+)\..*\.partial$/.exec(name) ?? [];
  return !!pid && !!started && processEnded(Number(pid), started);
}

/** The kept layers that no job uses and what ended providers did not finish, without changing anything. */
export function idleLayers(directory: string): IdleFile[] {
  return readNames(directory).flatMap(name => {
    const path = join(directory, name), leftover = abandoned(name);
    if (!leftover && !parseSha256(name).ok) return [];
    // A job that uses a layer has one more link to it.
    const idle = () => {
      const info = lstatSync(path, { throwIfNoEntry: false });
      return info?.isFile() && info.nlink === 1 && (!process.getuid || info.uid === process.getuid()) ? info : undefined;
    };
    const info = idle();
    return info ? [{ path, bytes: info.blocks * 512, used: info.mtimeMs, leftover, remove() {
      const now = idle();
      if (now?.ino !== info.ino || now.mtimeMs !== info.mtimeMs) return false;
      unlink(path);
      return true;
    } }] : [];
  });
}

/** Disk space promised to files that are still being written. */
interface Claim { bytes: number; path?: string; sha256?: Sha256 }

/**
 * Manifests, configurations and compressed layers by digest, for this machine and the others on its network. Every
 * file is checked against its digest before it gets its name, whoever sent it, so a peer need not be trusted with content.
 */
export async function openImageLayers(directory: string, { room, fetch, network, log, timing: changed }: ImageLayerStoreOptions) {
  const timing = { ...defaultTiming, ...changed };
  const pathOf = (digest: Sha256) => join(directory, digest);
  const names = () => readNames(directory);
  for (const name of names()) {
    if (abandoned(name)) await rm(join(directory, name), { force: true });
  }
  const downloading = limiter(registryDownloads);
  const stop = new AbortController();
  const tokens = new Map<string, Promise<string>>();
  const openImage = (image: GuestImageRoot, signal: AbortSignal, documents?: DocumentCache) => openRegistryImage(image, { signal, tokens,
    ...(fetch && { fetch }), ...(timing.registry && { patience: timing.registry }), ...(documents && { documents }) });

  function files() {
    return names().flatMap(name => {
      const digest = parseSha256(name);
      const info = digest.ok ? lstatSync(join(directory, name), { throwIfNoEntry: false }) : undefined;
      // A job that uses a file has one more link to it, and removing the name would free nothing.
      return info?.isFile() ? [{ path: join(directory, name), bytes: info.blocks * 512, used: info.mtimeMs, idle: info.nlink === 1 }] : [];
    });
  }
  const total = (list: readonly { bytes: number }[]) => list.reduce((sum, file) => sum + file.bytes, 0);

  /** Remove idle files, those unused for longest first, until `enough`. */
  function evict(enough: () => boolean, keep?: string) {
    let removed = 0;
    for (const { path, bytes, idle } of files().sort((a, b) => a.used - b.used)) {
      if (enough()) break;
      if (!idle || path === keep) continue;
      unlink(path);
      removed += bytes;
    }
    return removed;
  }

  const claims = new Set<Claim>();
  const pendingBytes = () => [...claims].reduce((sum, { bytes, path }) =>
    sum + Math.max(0, bytes - (path === undefined ? 0 : lstatSync(path, { throwIfNoEntry: false })?.blocks ?? 0) * 512), 0);
  const free = () => room() - pendingBytes();
  /** Promise disk space in one step with the reading that shows it. Only this provider's own jobs may evict for it. */
  function claim(bytes: number, mayEvict: boolean): Claim {
    if (mayEvict && bytes <= free() + total(files().filter(file => file.idle))) evict(() => bytes <= free());
    if (bytes > free()) throw new ImageSpaceError(`The image's layers need ${bytes} bytes of disk space, with ${Math.max(0, free())} available`);
    const claimed = { bytes };
    claims.add(claimed);
    return claimed;
  }

  /** Write a file that `write` checks, and give it its name once it is complete and on disk. Returns its size. */
  async function add({ sha256, bytes }: ImageFile, from: Claim | "own" | "peer", write: (file: FileHandle) => Promise<number>) {
    const drawn = typeof from === "object" && from.bytes >= bytes ? from : undefined;
    const claimed: Claim = drawn ? { bytes } : claim(bytes, from !== "peer");
    claimed.sha256 = sha256;
    if (drawn) {
      drawn.bytes -= bytes;
      claims.add(claimed);
    }
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const partial = claimed.path = join(directory, `.${process.pid}.${startOf(process.pid)}.${randomUUID()}.partial`);
      try {
        const file = await open(partial, "wx", 0o600);
        let size;
        try {
          size = await write(file);
          // Without this a power loss could leave the name with other bytes.
          await file.sync();
        } finally { await file.close(); }
        await rename(partial, pathOf(sha256));
        // Only now, when the bytes are here, does a file push others out.
        evict(() => total(files()) <= layerCap, pathOf(sha256));
        return size;
      } catch (error) {
        await rm(partial, { force: true });
        if (drawn) drawn.bytes += bytes;
        throw error;
      }
    } finally { claims.delete(claimed); }
  }

  async function digestOf(path: string) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path, { highWaterMark: MiB })) hash.update(chunk);
    return hash.digest("hex");
  }

  /** A kept manifest or configuration. One that does not match its digest any more is removed. */
  async function readDocument(digest: Sha256) {
    const body = await readFile(pathOf(digest)).catch(error => {
      if (field(error, "code") === "ENOENT") return undefined;
      throw error;
    });
    if (!body || createHash("sha256").update(body).digest("hex") === digest) return body;
    unlink(pathOf(digest));
  }

  /** How much of a file that is on its way has been written. */
  const receivedBytes = (digest: Sha256) => Math.max(0, ...[...claims].filter(({ sha256 }) => sha256 === digest)
    .map(({ path }) => path === undefined ? 0 : lstatSync(path, { throwIfNoEntry: false })?.size ?? 0));

  /** Download one file from its registry into the store. Returns its size. */
  const fromRegistry = (image: GuestImageRoot, wanted: ImageFile, from: Claim | "own" | "peer", signal: AbortSignal) =>
    downloading(image.image.split("/")[0]!, from === "peer", signal, async () => {
      const client = openImage(image, signal);
      if (wanted.kind === "blobs" && wanted.bytes) return add(wanted, from, file => client.download(wanted, file));
      const body = await client.document(wanted.kind, wanted.sha256);
      return add({ ...wanted, bytes: body.length }, from, async file => {
        await file.writeFile(body);
        return body.length;
      });
    });

  /**
   * Copy one file from another provider, which may take only so long for it. Returns its size, or nothing when the other
   * does not have it and will not fetch it.
   */
  async function copy(peer: ImagePeer, image: GuestImageRoot, manifest: Sha256, wanted: ImageFile, mayFetch: boolean, from: Claim | "own", quiet: QuietTime, signal: AbortSignal) {
    const query = new URLSearchParams({ image: image.image, root: image.sha256, manifest, ...(mayFetch && { fetch: "1" }) });
    const late = new AbortController();
    const patience = setTimeout(() => late.abort(new Error("The provider took too long")), timing.peerMs + wanted.bytes / timing.peerBytesPerSecond * 1000);
    let received = 0;
    async function* listened(response: AsyncIterable<Buffer>) {
      for await (const chunk of response) {
        quiet.heard();
        yield chunk;
      }
    }
    using _waiting = quiet.wait();
    const limit = AbortSignal.any([signal, late.signal, quiet.signal]);
    try {
      for (;;) {
        limit.throwIfAborted();
        const asked = performance.now();
        // The wait ends with the signal whatever the request does about it. An answer after that is dropped.
        const reply = peer.request(`${imageFilePath}${wanted.sha256}?${query}`, limit);
        const response = await abortable(() => reply, limit).catch((error: unknown) => {
          reply.then(late => late.destroy(), () => {});
          throw error;
        });
        const abort = () => response.destroy(limit.reason);
        limit.addEventListener("abort", abort, { once: true });
        try {
          if (response.statusCode === 200) return await add(wanted, from, file => writeVerified(listened(response), wanted, file, `Provider ${peer.id}`, limit));
          if (response.statusCode !== 202) return undefined;
          // Only bytes of a layer count, and only new ones. A provider can promise for ever.
          const arrived = Number(response.headers[receivedHeader]);
          if (arrived > received && arrived <= wanted.bytes) {
            received = arrived;
            quiet.heard();
          }
        } finally {
          limit.removeEventListener("abort", abort);
          response.destroy();
        }
        // A provider holds the request while it downloads. One that answers at once must not be asked in a tight loop.
        await sleep(Math.max(0, 1_000 - (performance.now() - asked)), undefined, { signal: limit });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ImageSpaceError) throw error;
      log?.(`fabric: could not copy an image layer from ${peer.id}: ${errorMessage(limit.aborted ? limit.reason : error)}`);
      return undefined;
    } finally {
      clearTimeout(patience);
    }
  }

  /**
   * Finds an image's files: on this machine, on a provider of the same network that has them, through the one
   * provider that fetches for that network, and last from the registry.
   */
  async function source(image: GuestImageRoot, signal: AbortSignal) {
    const { before, after } = await network?.(signal) ?? { before: [], after: [] };
    const traffic: ImageTraffic = { registry: 0, peer: 0 };
    let holder: ImagePeer | undefined, searched = false;
    /** The manifest that names the files asked for next. Another provider serves only what it names. */
    let manifest = image.sha256;
    const refused = new Set<ImagePeer>(), quiet = quietTime(timing.silenceMs);

    async function obtain(wanted: ImageFile, from: Claim | "own" = "own"): Promise<void> {
      if (lstatSync(pathOf(wanted.sha256), { throwIfNoEntry: false })?.isFile()) {
        await utimes(pathOf(wanted.sha256), new Date(), new Date()).catch(() => {});
        return;
      }
      const copied = async (peer: ImagePeer, mayFetch: boolean) => {
        if (refused.has(peer) || quiet.signal.aborted) return false;
        const size = await copy(peer, image, manifest, wanted, mayFetch, from, quiet, signal);
        if (size !== undefined) traffic.peer += size;
        // Whoever fails once is not waited for again.
        else if (mayFetch) refused.add(peer);
        return size !== undefined;
      };
      if (!searched) {
        // The first file is the manifest. Whoever has it has, or recently had, the rest. Ask all at once, so one
        // machine that is off delays nothing.
        searched = true;
        const found = new AbortController(), search = quietTime(timing.searchMs);
        const asking = AbortSignal.any([signal, found.signal]);
        const first = await Promise.any([...before, ...after].map(async peer => {
          const size = await copy(peer, image, manifest, wanted, false, from, search, asking);
          if (size === undefined) throw new Error("The provider does not have the image");
          return { peer, size };
        })).catch(() => undefined);
        found.abort();
        signal.throwIfAborted();
        if (first) {
          holder = first.peer;
          traffic.peer += first.size;
          return;
        }
      }
      if (holder) {
        if (await copied(holder, false)) return;
        holder = undefined;
      }
      for (const peer of before) if (await copied(peer, true)) return;
      // Layers arrive at the same time, so read the count only once this one is here.
      const bytes = await fromRegistry(image, wanted, from, signal);
      traffic.registry += bytes;
    }

    const client = openImage(image, signal, {
      async load(digest, kind) {
        if (kind === "manifests") manifest = digest;
        for (let attempt = 0; attempt < 2; attempt++) {
          await obtain({ sha256: digest, kind, bytes: 0 });
          const body = await readDocument(digest);
          if (body) return body;
        }
      },
    });
    return {
      traffic, read: client.read,
      /** Promise the disk space of all the layers that are not here yet, before the first one is written. */
      reserve(layers: readonly Pick<ImageFile, "sha256" | "bytes">[]) {
        const claimed = claim(total(layers.filter(layer => !lstatSync(pathOf(layer.sha256), { throwIfNoEntry: false }))), true);
        return Object.assign(claimed, { [Symbol.dispose]: () => { claims.delete(claimed); } });
      },
      /** Put a layer at `path`, as a link that no eviction can take away. */
      async layer(layer: ImageFile, path: string, from?: Claim) {
        for (let attempt = 0; ; attempt++) {
          await obtain(layer, from);
          try { return await link(pathOf(layer.sha256), path); }
          catch (error) { if (field(error, "code") !== "ENOENT" || attempt === 2) throw error; }
        }
      },
    };
  }

  /** Downloads that other providers wait for. They share one of each file, which ends when none of them asks any more. */
  const forPeers = new Map<Sha256, { done: Promise<void>; failure?: string; join(): () => void }>();
  function fetchFor(image: GuestImageRoot, wanted: ImageFile, caller: string) {
    const running = forPeers.get(wanted.sha256);
    if (running) return running;
    const abandoned = new AbortController();
    let asking = 0, timer: NodeJS.Timeout | undefined;
    const current: { done: Promise<void>; failure?: string; join(): () => void } = {
      join() {
        asking++;
        clearTimeout(timer);
        return () => { if (!--asking) timer = setTimeout(() => abandoned.abort(new Error("Nobody waits for it any more")), timing.abandonedMs).unref(); };
      },
      done: fromRegistry(image, wanted, "peer", AbortSignal.any([stop.signal, abandoned.signal])).then(size => {
        log?.(`fabric: fetched ${size} bytes of ${image.image} from its registry for ${caller}`);
      }, (error: unknown) => {
        current.failure = errorMessage(error);
        log?.(`fabric: could not fetch ${image.image} for ${caller}: ${current.failure}`);
      }).finally(() => {
        clearTimeout(timer);
        forPeers.delete(wanted.sha256);
      }),
    };
    forPeers.set(wanted.sha256, current);
    return current;
  }

  return {
    source, evict, pendingBytes,
    /** What eviction could free. */
    idleBytes: () => total(files().filter(file => file.idle)),
    close: () => stop.abort(new Error("The provider is closing")),
    /** After an image did not unpack: remove the kept layers that changed on disk. Says whether there were any. */
    async discardDamaged(layers: readonly { sha256: Sha256; path: string }[]) {
      let found = false;
      for (const { sha256, path } of layers) {
        if (await digestOf(path) === sha256) continue;
        found = true;
        if (lstatSync(pathOf(sha256), { throwIfNoEntry: false })?.ino === lstatSync(path).ino) unlink(pathOf(sha256));
        log?.(`fabric: removed a damaged image layer ${sha256}`);
      }
      return found;
    },
    /**
     * Serve a file of the image that a request names, or fetch it when asked to. The caller has shown its guest-jobs
     * grant. The size and the right to a file come from the image's own manifest, never from the request.
     */
    async serve(request: IncomingMessage, response: ServerResponse, pathname: string, caller: ProviderId) {
      const { searchParams: query } = new URL(request.url!, "http://provider");
      const digest = parseSha256(pathname.slice(imageFilePath.length)), manifest = parseSha256(query.get("manifest") ?? "");
      const parsed = parseJobRootJson(JSON.stringify({ image: query.get("image"), sha256: query.get("root") }));
      if (!digest.ok || !manifest.ok || !parsed.ok || !isImageRoot(parsed.value)) {
        return membershipResponse(response, 400, { error: "Invalid image layer request" });
      }
      const image = parsed.value, mayFetch = query.has("fetch"), until = AbortSignal.timeout(timing.holdMs);
      const left = new AbortController();
      response.once("close", () => left.abort());

      /** Waits for a file a while. It is here, still on its way, or not to be had. */
      async function ready(wanted: ImageFile) {
        const held = () => !!lstatSync(pathOf(wanted.sha256), { throwIfNoEntry: false })?.isFile();
        if (held()) return true;
        if (!mayFetch) return refuse(404, {});
        const current = fetchFor(image, wanted, caller), leave = current.join();
        try {
          const waiting = AbortSignal.any([until, left.signal]);
          if (!waiting.aborted) await Promise.race([current.done, new Promise<void>(resolve => waiting.addEventListener("abort", () => resolve(), { once: true }))]);
        } finally { leave(); }
        if (held()) return true;
        if (current.failure !== undefined) return refuse(502, { error: current.failure });
        response.setHeader(receivedHeader, receivedBytes(wanted.sha256));
        return refuse(202, {});
      }
      const refuse = (status: number, body: object) => {
        membershipResponse(response, status, body);
        return false;
      };
      /** The files a manifest names, once this provider has it. */
      async function filesOf(document: Sha256) {
        if (!await ready({ sha256: document, kind: "manifests", bytes: 0 })) return;
        const body = await readDocument(document);
        if (body) return namedFiles(body);
        refuse(404, {});
      }

      let wanted: ImageFile | undefined = { sha256: digest.value, kind: "manifests", bytes: 0 };
      if (digest.value !== image.sha256) {
        const named = await filesOf(image.sha256);
        if (!named) return;
        wanted = named.find(file => file.sha256 === digest.value);
        if (!wanted && manifest.value !== image.sha256 && named.some(file => file.sha256 === manifest.value && file.kind === "manifests")) {
          const inner = await filesOf(manifest.value);
          if (!inner) return;
          wanted = inner.find(file => file.sha256 === digest.value);
        }
      }
      if (!wanted) return void refuse(404, { error: "The image does not name this file" });
      // A layer that this machine would not keep is no use to another.
      if (wanted.bytes > layerCap) return void refuse(404, { error: "The layer is too large to pass on" });
      if (!await ready(wanted)) return;
      const file = await open(pathOf(wanted.sha256), "r").catch(() => undefined);
      if (!file) return void refuse(404, {});
      const hash = createHash("sha256"), { size } = await file.stat();
      let sent = 0;
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": size });
      await utimes(pathOf(wanted.sha256), new Date(), new Date()).catch(() => {});
      // The stream closes the file. A caller that leaves ends the transfer.
      await pipeline(file.createReadStream({ highWaterMark: MiB }), async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          sent += chunk.length;
          yield chunk;
        }
      }, response).catch(() => {});
      // The caller finds out itself. The next one should not get the same bytes.
      if (sent === size && hash.digest("hex") !== wanted.sha256) unlink(pathOf(wanted.sha256));
    },
  };
}

export type ImageLayers = Awaited<ReturnType<typeof openImageLayers>>;
