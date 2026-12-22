import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { decodeJsonText, guestPlatform, parseSha256 } from "@fabric/contract";
import type { GuestArchitecture, GuestImageRoot, Sha256 } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";
import { publicFetch } from "./public-fetch.ts";

/** The registry refused, or sent something other than the image the digest names. Its message holds no URL or credential. */
export class ImageFetchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ImageFetchError";
  }
}

export interface RegistryLayer {
  readonly sha256: Sha256;
  readonly bytes: number;
  readonly compression: "gzip" | "zstd" | "none";
  readonly diffId: Sha256;
}

/** An image for one platform, from a manifest and a configuration that match their digests. */
export interface RegistryImage {
  readonly platform: `linux/${string}`;
  readonly layers: readonly RegistryLayer[];
  readonly env: Readonly<Record<string, string>>;
  readonly user?: string;
  readonly cwd?: string;
  readonly command: readonly string[];
}

/** A file of an image. `bytes` is zero for a manifest or configuration whose size nobody has named. */
export interface ImageFile {
  readonly sha256: Sha256;
  readonly bytes: number;
  readonly kind: "manifests" | "blobs";
}

/** Write what `source` sends to an empty file. Rejects unless its length and digest are the ones named. Returns the length. */
export async function writeVerified(source: AsyncIterable<Uint8Array>, { sha256, bytes }: ImageFile, file: FileHandle, sender: string, signal: AbortSignal) {
  const hash = createHash("sha256"), limit = bytes || documentLimit;
  let received = 0;
  async function* checked() {
    for await (const chunk of source) {
      received += chunk.byteLength;
      if (received > limit) throw new ImageFetchError(`${sender} sent more bytes than sha256:${sha256} has`);
      hash.update(chunk);
      yield chunk;
    }
  }
  await file.writeFile(checked(), { signal });
  if (bytes && received !== bytes || hash.digest("hex") !== sha256) throw new ImageFetchError(`${sender} sent a layer that does not match sha256:${sha256}`);
  return received;
}

/** The files that a manifest or an index names, with the sizes it gives them. Nothing for any other document. */
export function namedFiles(body: Buffer): ImageFile[] {
  const decoded = decodeJsonText(body.toString("utf8"));
  if (!decoded.ok || !isRecord(decoded.value)) return [];
  const { manifests, config, layers } = decoded.value;
  const file = (value: unknown, kind: ImageFile["kind"]) => {
    if (!isRecord(value) || typeof value.digest !== "string" || !value.digest.startsWith("sha256:")) return [];
    const digest = parseSha256(value.digest.slice(7)), { size } = value;
    return digest.ok && typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? [{ sha256: digest.value, bytes: size, kind }] : [];
  };
  return Array.isArray(manifests) ? manifests.flatMap(entry => file(entry, "manifests"))
    : [config, ...Array.isArray(layers) ? layers : []].flatMap(entry => file(entry, "blobs"));
}

/** Keeps manifests and configurations between runs. What it returns is checked against the digest again. */
export interface DocumentCache {
  load(digest: Sha256, kind: ImageFile["kind"]): Promise<Buffer | undefined>;
  save?(digest: Sha256, bytes: Buffer): Promise<void>;
}

/** How slow a registry may be before its download is given up, so that it cannot hold a place for long. */
export interface Patience {
  /** How long it may send nothing. */
  readonly silenceMs: number;
  /** After this long, a download must have averaged `bytesPerSecond`. */
  readonly graceMs: number;
  readonly bytesPerSecond: number;
}
const registryPatience: Patience = { silenceMs: 30_000, graceMs: 60_000, bytesPerSecond: 64 * 1024 };

export interface RegistryOptions {
  readonly signal: AbortSignal;
  readonly patience?: Patience;
  /** Tokens by registry and repository, for readers that should share them. */
  readonly tokens?: Map<string, Promise<string>>;
  readonly documents?: DocumentCache;
  readonly fetch?: typeof globalThis.fetch;
}

const documentLimit = 4 << 20;
const layerLimit = 127;
const indexTypes = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const manifestTypes = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
const layerTypes: Record<string, RegistryLayer["compression"]> = {
  "application/vnd.oci.image.layer.v1.tar": "none",
  "application/vnd.oci.image.layer.v1.tar+gzip": "gzip",
  "application/vnd.oci.image.layer.v1.tar+zstd": "zstd",
  "application/vnd.docker.image.rootfs.diff.tar": "none",
  "application/vnd.docker.image.rootfs.diff.tar.gzip": "gzip",
};

/**
 * Reads one public image from its registry, over HTTPS and from public addresses only. Everything it returns has matched a digest that leads back to
 * the one that names the image.
 */
export function openRegistryImage({ image, sha256 }: GuestImageRoot, { signal, documents, fetch = publicFetch, patience = registryPatience, tokens = new Map() }: RegistryOptions) {
  const slash = image.indexOf("/");
  const registry = image.slice(0, slash), repository = image.slice(slash + 1);
  const origin = `https://${registry === "docker.io" ? "registry-1.docker.io" : registry}`;
  const name = `${image}@sha256:${sha256}`;
  const needsLogin = () => new ImageFetchError(`${registry} needs a login for ${name}. Fabric fetches public images only`);

  /** One request, which ends when it takes too long. Whoever gets the reply reads it with `chunks` or drops it. */
  async function send(url: URL, headers: Record<string, string>) {
    const late = new AbortController(), started = performance.now();
    let received = 0;
    const timer = setTimeout(() => late.abort(new ImageFetchError(`${url.host} stopped answering while Fabric fetched ${name}`)), patience.silenceMs);
    const lifetime = AbortSignal.any([signal, late.signal]);
    const watch = {
      signal: lifetime,
      heard(bytes: number) {
        timer.refresh();
        received += bytes;
        const elapsed = performance.now() - started;
        if (elapsed > patience.graceMs && received / elapsed * 1000 < patience.bytesPerSecond) {
          throw new ImageFetchError(`${url.host} sends ${name} too slowly`);
        }
      },
      end() {
        clearTimeout(timer);
        late.abort();
      },
    };
    const aborted = Promise.withResolvers<never>();
    lifetime.addEventListener("abort", () => aborted.reject(lifetime.reason), { once: true });
    // Settled or not, nobody waits for it once the reply is here.
    aborted.promise.catch(() => {});
    try {
      return { response: await Promise.race([fetch(url, { headers, redirect: "manual", signal: lifetime }), aborted.promise]), watch };
    } catch (error) {
      watch.end();
      signal.throwIfAborted();
      if (error instanceof ImageFetchError) throw error;
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      throw new ImageFetchError(`Could not reach ${url.host} for ${name}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  type Reply = Awaited<ReturnType<typeof send>>;
  function drop({ response, watch }: Reply) {
    watch.end();
    void response.body?.cancel().catch(() => {});
  }

  /** Follows redirects itself: only to HTTPS, and without the token once the host changes. */
  async function request(url: URL, headers: Record<string, string>): Promise<Reply> {
    for (let hops = 0; hops < 5; hops++) {
      const reply = await send(url, headers);
      const location = reply.response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(reply.response.status) || !location) return reply;
      drop(reply);
      const next = new URL(location, url);
      if (next.protocol !== "https:") throw new ImageFetchError(`${url.host} redirected ${name} to an address without HTTPS`);
      if (next.origin !== url.origin) headers = Object.fromEntries(Object.entries(headers).filter(([key]) => key !== "authorization"));
      url = next;
    }
    throw new ImageFetchError(`${registry} redirected ${name} too many times`);
  }

  async function* chunks({ response, watch }: Reply): AsyncGenerator<Uint8Array> {
    const reader = response.body!.getReader();
    // Cancelling the reader ends a read that is waiting.
    watch.signal.addEventListener("abort", () => { void reader.cancel().catch(() => {}); }, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        watch.signal.throwIfAborted();
        if (done) return;
        watch.heard(value.byteLength);
        yield value;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ImageFetchError) throw error;
      throw new ImageFetchError(`The download of ${name} from ${registry} was interrupted`, { cause: error });
    } finally {
      watch.end();
    }
  }
  async function text(reply: Reply) {
    const parts: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of chunks(reply)) {
      bytes += chunk.byteLength;
      if (bytes > documentLimit) throw new ImageFetchError(`${registry} sent an oversized document for ${name}`);
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  }

  /** Two hosts of one domain, such as auth.docker.io and registry-1.docker.io. */
  const domain = (host: string) => host.split(".").slice(-2).join(".");

  /** A token for anonymous reads. It comes from the registry's own domain, without redirects, and goes to the registry alone. */
  async function anonymousToken(challenge: string | null) {
    const bearer = /^bearer\s+(.*)$/i.exec(challenge ?? "")?.[1];
    const fields = Object.fromEntries([...(bearer ?? "").matchAll(/(\w+)=(?:"([^"]*)"|([^",\s]+))/g)].map(match => [match[1]!, match[2] ?? match[3]!]));
    if (!fields.realm?.startsWith("https://") || !URL.canParse(fields.realm)) throw needsLogin();
    const url = new URL(fields.realm);
    if (domain(url.hostname) !== domain(new URL(origin).hostname)) throw new ImageFetchError(`${registry} sends its readers to ${url.host} for a token. Fabric asks only the registry's own domain`);
    if (fields.service) url.searchParams.set("service", fields.service);
    url.searchParams.set("scope", `repository:${repository}:pull`);
    const reply = await send(url, {});
    if (!reply.response.ok || !reply.response.body) {
      drop(reply);
      throw needsLogin();
    }
    const decoded = decodeJsonText((await text(reply)).toString("utf8"));
    const issued = decoded.ok && isRecord(decoded.value) ? decoded.value.token ?? decoded.value.access_token : undefined;
    if (typeof issued !== "string") throw needsLogin();
    return issued;
  }

  async function get(path: string, accept?: string): Promise<Reply> {
    const url = new URL(`/v2/${repository}/${path}`, origin);
    const ask = async (credential?: string) => request(url, { ...(accept && { accept }), ...(credential && { authorization: `Bearer ${credential}` }) });
    const used = tokens.get(image);
    // A token that another reader gave up on is asked for again.
    let reply = await ask(await used?.catch(() => undefined));
    if (reply.response.status === 401) {
      const challenge = reply.response.headers.get("www-authenticate");
      drop(reply);
      // Downloads that find the token missing or expired together ask for one.
      let token = tokens.get(image);
      if (!token || token === used) {
        token = anonymousToken(challenge);
        token.catch(() => {});
        if (tokens.size >= 64) tokens.clear();
        tokens.set(image, token);
      }
      reply = await ask(await token.catch(error => {
        signal.throwIfAborted();
        // The other reader's request ended with it.
        if (error instanceof ImageFetchError) throw error;
        return anonymousToken(challenge);
      }));
    }
    const { status, ok, body } = reply.response;
    if (ok && body) return reply;
    drop(reply);
    if (status === 401 || status === 403) throw needsLogin();
    throw new ImageFetchError(status === 404 ? `${registry} has no ${name}`
      : status === 429 ? `${registry} limits downloads from this network at the moment. Try again later`
        : `${registry} answered HTTP ${status} for ${name}`);
  }

  const matches = (bytes: Uint8Array, digest: Sha256) => createHash("sha256").update(bytes).digest("hex") === digest;
  /** A manifest or configuration from the registry. */
  async function document(kind: ImageFile["kind"], digest: Sha256) {
    const body = await text(await get(`${kind}/sha256:${digest}`, kind === "manifests" ? [...indexTypes, ...manifestTypes].join(", ") : undefined));
    if (!matches(body, digest)) throw new ImageFetchError(`${registry} sent a document that does not match sha256:${digest} in ${name}`);
    return body;
  }

  async function verified(kind: ImageFile["kind"], digest: Sha256) {
    let body = await documents?.load(digest, kind);
    if (!body || !matches(body, digest)) {
      body = await document(kind, digest);
      await documents?.save?.(digest, body);
    }
    const decoded = decodeJsonText(body.toString("utf8"));
    if (!decoded.ok || !isRecord(decoded.value)) throw invalid();
    return decoded.value;
  }
  const invalid = () => new ImageFetchError(`${name} is not a container image that Fabric can read`);

  function descriptor(value: unknown) {
    if (!isRecord(value) || typeof value.digest !== "string" || !value.digest.startsWith("sha256:")) throw invalid();
    const digest = parseSha256(value.digest.slice(7));
    const { size: bytes, mediaType } = value;
    if (!digest.ok || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) throw invalid();
    return { sha256: digest.value, bytes, mediaType: typeof mediaType === "string" ? mediaType : "" };
  }
  const list = (value: unknown): unknown[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw invalid();
    return value;
  };
  const strings = (value: unknown) => list(value).map(item => {
    if (typeof item !== "string" || item.includes("\0")) throw invalid();
    return item;
  });
  const optional = (value: unknown) => {
    if (value !== undefined && value !== null && (typeof value !== "string" || value.includes("\0"))) throw invalid();
    return value || undefined;
  };

  return {
    document,
    /** The manifest, layers and defaults for one instruction set. */
    async read(architecture: GuestArchitecture): Promise<RegistryImage> {
      const platform = guestPlatform(architecture);
      let manifest = await verified("manifests", sha256);
      if (Array.isArray(manifest.manifests)) {
        const match = manifest.manifests.find((entry: unknown) => isRecord(entry) && isRecord(entry.platform) &&
          entry.platform.os === "linux" && entry.platform.architecture === architecture);
        if (!match) throw new ImageFetchError(`${name} has no image for ${platform}`);
        manifest = await verified("manifests", descriptor(match).sha256);
      }
      const configuration = descriptor(manifest.config);
      const described = await verified("blobs", configuration.sha256);
      if (described.os !== "linux" || described.architecture !== architecture) {
        throw new ImageFetchError(`${name} is for ${String(described.os)}/${String(described.architecture)}, and this guest needs ${platform}`);
      }
      const layers = list(manifest.layers).map(descriptor);
      const diffIds = strings(isRecord(described.rootfs) ? described.rootfs.diff_ids : undefined);
      if (!layers.length || layers.length > layerLimit || layers.length !== diffIds.length) throw invalid();
      const { Env, User, WorkingDir, Entrypoint, Cmd } = isRecord(described.config) ? described.config : {};
      const user = optional(User), cwd = optional(WorkingDir);
      if (cwd && !cwd.startsWith("/")) throw invalid();
      return {
        platform, command: [...strings(Entrypoint), ...strings(Cmd)], ...(user && { user }), ...(cwd && { cwd }),
        env: Object.fromEntries(strings(Env).map(entry => {
          const equals = entry.indexOf("=");
          if (equals < 1) throw invalid();
          return [entry.slice(0, equals), entry.slice(equals + 1)];
        })),
        layers: layers.map(({ sha256, bytes, mediaType }, index) => {
          const compression = Object.hasOwn(layerTypes, mediaType) ? layerTypes[mediaType] : undefined;
          if (!compression) throw new ImageFetchError(`${name} has a layer of type ${JSON.stringify(mediaType)}, which Fabric cannot unpack`);
          const diffId = parseSha256(diffIds[index]!.replace(/^sha256:/, ""));
          if (!diffId.ok) throw invalid();
          return { sha256, bytes, compression, diffId: diffId.value };
        }),
      };
    },
    /** Write one compressed layer to an empty file. Rejects unless its length and digest are the manifest's. */
    async download(layer: ImageFile, file: FileHandle) {
      const reply = await get(`blobs/sha256:${layer.sha256}`);
      // A cancelled write never starts to read.
      try { return await writeVerified(chunks(reply), layer, file, registry, signal); }
      finally { drop(reply); }
    },
  };
}
