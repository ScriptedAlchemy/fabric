import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { decodeJsonText, guestPlatform, parseSha256 } from "@fabric/contract";
import type { GuestArchitecture, GuestImageRoot, Sha256 } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";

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

/** Keeps manifests and configurations between runs. What it returns is checked against the digest again. */
export interface DocumentCache {
  load(digest: Sha256): Promise<Buffer | undefined>;
  save(digest: Sha256, bytes: Buffer): Promise<void>;
}

export interface RegistryOptions {
  readonly signal: AbortSignal;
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
 * Reads one public image from its registry over HTTPS. Everything it returns has matched a digest that leads back to
 * the one that names the image.
 */
export function openRegistryImage({ image, sha256 }: GuestImageRoot, { signal, documents, fetch = globalThis.fetch }: RegistryOptions) {
  const slash = image.indexOf("/");
  const registry = image.slice(0, slash), repository = image.slice(slash + 1);
  const origin = `https://${registry === "docker.io" ? "registry-1.docker.io" : registry}`;
  const name = `${image}@sha256:${sha256}`;
  let token: Promise<string> | undefined;

  /** Follows redirects itself: only to HTTPS, and without the token once the host changes. */
  async function request(url: URL, headers: Record<string, string>) {
    for (let hops = 0; hops < 5; hops++) {
      let response;
      try { response = await fetch(url, { headers, redirect: "manual", signal }); }
      catch (error) {
        signal.throwIfAborted();
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
        throw new ImageFetchError(`Could not reach ${url.host} for ${name}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
      await response.body?.cancel();
      const next = new URL(location, url);
      if (next.protocol !== "https:") throw new ImageFetchError(`${url.host} redirected ${name} to an address without HTTPS`);
      if (next.origin !== url.origin) headers = Object.fromEntries(Object.entries(headers).filter(([key]) => key !== "authorization"));
      url = next;
    }
    throw new ImageFetchError(`${registry} redirected ${name} too many times`);
  }

  async function anonymousToken(challenge: string | null) {
    const bearer = /^bearer\s+(.*)$/i.exec(challenge ?? "")?.[1];
    const fields = Object.fromEntries([...(bearer ?? "").matchAll(/(\w+)="([^"]*)"/g)].map(match => [match[1]!, match[2]!]));
    if (!fields.realm?.startsWith("https://")) throw new ImageFetchError(`${registry} needs a login for ${name}. Fabric fetches public images only`);
    const url = new URL(fields.realm);
    if (fields.service) url.searchParams.set("service", fields.service);
    url.searchParams.set("scope", `repository:${repository}:pull`);
    const response = await request(url, {});
    const reply = response.ok ? decodeJsonText((await document(response)).toString("utf8")) : undefined;
    if (!response.ok) await response.body?.cancel();
    const issued = reply?.ok && isRecord(reply.value) ? reply.value.token ?? reply.value.access_token : undefined;
    if (typeof issued !== "string") throw new ImageFetchError(`${registry} needs a login for ${name}. Fabric fetches public images only`);
    return issued;
  }

  async function get(path: string, accept?: string): Promise<Response> {
    const url = new URL(`/v2/${repository}/${path}`, origin);
    const send = async (credential?: string) => request(url, { ...(accept && { accept }), ...(credential && { authorization: `Bearer ${credential}` }) });
    const used = token;
    let response = await send(await used);
    if (response.status === 401) {
      const challenge = response.headers.get("www-authenticate");
      await response.body?.cancel();
      // Downloads that find the token missing or expired together ask for one.
      if (token === used) token = anonymousToken(challenge);
      response = await send(await token);
    }
    if (response.ok && response.body) return response;
    await response.body?.cancel();
    throw new ImageFetchError(response.status === 401 || response.status === 403
      ? `${registry} needs a login for ${name}. Fabric fetches public images only`
      : response.status === 404 ? `${registry} has no ${name}`
        : response.status === 429 ? `${registry} limits downloads from this network at the moment. Try again later`
          : `${registry} answered HTTP ${response.status} for ${name}`);
  }

  async function* chunks(response: Response, limit: number): AsyncGenerator<Uint8Array> {
    let bytes = 0;
    try {
      for await (const chunk of response.body!) {
        bytes += chunk.byteLength;
        if (bytes > limit) throw new ImageFetchError(`${registry} sent more bytes than ${name} declares`);
        yield chunk;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ImageFetchError) throw error;
      throw new ImageFetchError(`The download of ${name} from ${registry} was interrupted`, { cause: error });
    }
  }
  async function document(response: Response) {
    const parts: Uint8Array[] = [];
    for await (const chunk of chunks(response, documentLimit)) parts.push(chunk);
    return Buffer.concat(parts);
  }

  async function verified(path: string, digest: Sha256, accept?: string) {
    const matches = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex") === digest;
    let body = await documents?.load(digest);
    if (!body || !matches(body)) {
      body = await document(await get(path, accept));
      if (!matches(body)) throw new ImageFetchError(`${registry} sent a document that does not match sha256:${digest} in ${name}`);
      await documents?.save(digest, body);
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
    /** The manifest, layers and defaults for one instruction set. */
    async read(architecture: GuestArchitecture): Promise<RegistryImage> {
      const platform = guestPlatform(architecture);
      const accept = [...indexTypes, ...manifestTypes].join(", ");
      let manifest = await verified(`manifests/sha256:${sha256}`, sha256, accept);
      if (Array.isArray(manifest.manifests)) {
        const match = manifest.manifests.find((entry: unknown) => isRecord(entry) && isRecord(entry.platform) &&
          entry.platform.os === "linux" && entry.platform.architecture === architecture);
        if (!match) throw new ImageFetchError(`${name} has no image for ${platform}`);
        const chosen = descriptor(match);
        manifest = await verified(`manifests/sha256:${chosen.sha256}`, chosen.sha256, accept);
      }
      const configuration = descriptor(manifest.config);
      const described = await verified(`blobs/sha256:${configuration.sha256}`, configuration.sha256);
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
    async download(layer: RegistryLayer, file: FileHandle) {
      const response = await get(`blobs/sha256:${layer.sha256}`);
      const hash = createHash("sha256");
      let bytes = 0;
      async function* checked() {
        for await (const chunk of chunks(response, layer.bytes)) {
          hash.update(chunk);
          bytes += chunk.byteLength;
          yield chunk;
        }
      }
      await file.writeFile(checked(), { signal });
      if (bytes !== layer.bytes || hash.digest("hex") !== layer.sha256) {
        throw new ImageFetchError(`${registry} sent a layer that does not match sha256:${layer.sha256} in ${name}`);
      }
    },
  };
}
