import { createHash } from "node:crypto";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { guestArchitecture } from "@fabric/contract";
import { tar } from "./root-tar.mjs";

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const compressors = { gzip: gzipSync, zstd: zstdCompressSync, none: bytes => bytes };
const suffix = { gzip: "+gzip", zstd: "+zstd", none: "" };

/**
 * A registry that serves one image through the `fetch` it returns. Blobs redirect to another host, as Docker Hub's do.
 * `layers` are lists of tar entries. `tamper(path, bytes)` may replace what it sends.
 */
export function standInRegistry(layers, { config = {}, architecture = guestArchitecture(process.arch), compression = () => "gzip", tamper = (_path, bytes) => bytes, token = "anonymous" } = {}) {
  const contents = new Map(), requests = [];
  let active = 0, busiest = 0;
  const add = (kind, bytes, mediaType) => {
    const digest = `sha256:${sha256(bytes)}`;
    contents.set(`${kind}/${digest}`, { bytes, mediaType });
    return { digest, size: bytes.length, mediaType };
  };
  const json = value => Buffer.from(JSON.stringify(value));
  const tars = layers.map(entries => tar(entries));
  const described = tars.map((bytes, index) => {
    const kind = compression(index);
    return add("blobs", compressors[kind](bytes), `application/vnd.oci.image.layer.v1.tar${suffix[kind]}`);
  });
  const configuration = add("blobs", json({ os: "linux", architecture, config, rootfs: { type: "layers", diff_ids: tars.map(bytes => `sha256:${sha256(bytes)}`) } }),
    "application/vnd.oci.image.config.v1+json");
  const manifestType = "application/vnd.oci.image.manifest.v1+json", indexType = "application/vnd.oci.image.index.v1+json";
  const manifest = add("manifests", json({ schemaVersion: 2, mediaType: manifestType, config: configuration, layers: described }), manifestType);
  const index = add("manifests", json({ schemaVersion: 2, mediaType: indexType, manifests: [
    { ...manifest, platform: { os: "linux", architecture: "s390x" }, digest: `sha256:${"0".repeat(64)}` },
    { ...manifest, platform: { os: "linux", architecture } },
  ] }), indexType);

  async function fetch(input, { headers = {}, signal } = {}) {
    const url = new URL(input);
    requests.push({ host: url.host, path: url.pathname, authorization: headers.authorization });
    signal?.throwIfAborted();
    if (url.host === "auth.registry.test") return Response.json({ token });
    const path = url.pathname.replace(/^\/v2\/team\/tool\//, "").replace(/^\//, "");
    const found = contents.get(path);
    if (url.host === "registry.test") {
      if (headers.authorization !== `Bearer ${token}`) {
        return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.registry.test/token",service="registry.test"' } });
      }
      if (!found) return new Response("", { status: 404 });
      if (path.startsWith("blobs/")) return new Response(null, { status: 307, headers: { location: `https://cdn.test/${path}?signature=secret` } });
    } else if (headers.authorization) return new Response("", { status: 400 });
    const body = tamper(path, found.bytes);
    if (body instanceof Response) return body;
    busiest = Math.max(busiest, ++active);
    return new Response(new ReadableStream({
      async start(controller) {
        await new Promise(resolve => setImmediate(resolve));
        controller.enqueue(new Uint8Array(body));
        controller.close();
        active--;
      },
    }));
  }
  const digest = descriptor => descriptor.digest.slice(7);
  return { fetch, requests, bytes: wanted => [...contents].find(([name]) => name.endsWith(wanted))?.[1].bytes, layers: described, busiest: () => busiest, image: { image: "registry.test/team/tool", sha256: digest(index) }, manifest: digest(manifest) };
}
