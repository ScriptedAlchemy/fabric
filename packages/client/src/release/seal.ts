import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArtifactManifestJson, parsePublisherId, parseSha256, releaseNameFor } from "@fabric/contract";
import type { ArtifactManifest, ReleaseName, Sha256 } from "@fabric/contract";
import { readReleaseBytes, releaseFiles, sha256, RELEASE_NAME_PLACEHOLDER } from "./bytes.ts";
import { readFederationManifest } from "./federation-manifest.ts";
import { ReleaseRefused } from "./refusal.ts";

export interface SealRequest {
  readonly publisher: string;
  readonly capabilities: Readonly<Record<string, { readonly expose: string; readonly contracts: readonly number[] }>>;
  readonly kernels: readonly string[];
}

export interface SealedRelease {
  readonly digest: Sha256;
  readonly name: ReleaseName;
  readonly manifest: ArtifactManifest;
  readonly bytes: Uint8Array;
}

function manifestText(request: SealRequest, files: readonly { path: string; sha256: string; bytes: number }[]): string {
  const capabilities: Record<string, { expose: string; contracts: readonly number[] }> = {};
  for (const id of Object.keys(request.capabilities).sort()) {
    const capability = request.capabilities[id];
    if (capability === undefined) continue;
    capabilities[id] = { expose: capability.expose, contracts: [...capability.contracts] };
  }
  return JSON.stringify({
    schema: 1,
    publisher: request.publisher,
    files: [...files].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
    capabilities,
    kernels: [...request.kernels].sort(),
  });
}

export async function sealRelease(directory: string, request: SealRequest): Promise<SealedRelease> {
  const publisher = parsePublisherId(request.publisher);
  if (!publisher.ok) {
    throw new ReleaseRefused("invalid-manifest", { path: "$.publisher", message: publisher.error.message });
  }
  const files: { path: string; sha256: string; bytes: number }[] = [];
  for (const path of await releaseFiles(directory)) {
    const bytes = await readReleaseBytes(directory, path);
    if (path === "mf-manifest.json") {
      const federation = readFederationManifest(bytes);
      if (federation === undefined) {
        throw new ReleaseRefused("invalid-manifest", { path, message: "mf-manifest.json is not a Module Federation manifest" });
      }
      if (federation.name !== RELEASE_NAME_PLACEHOLDER || federation.id !== RELEASE_NAME_PLACEHOLDER ||
          federation.metaName !== RELEASE_NAME_PLACEHOLDER || federation.globalName !== RELEASE_NAME_PLACEHOLDER) {
        throw new ReleaseRefused("invalid-manifest", {
          path,
          message: "The container name must be the release placeholder so the cache can stamp the manifest digest",
        });
      }
    }
    files.push({ path, sha256: sha256(bytes), bytes: bytes.byteLength });
  }
  const text = manifestText({ ...request, publisher: publisher.value }, files);
  const parsed = parseArtifactManifestJson(text);
  if (!parsed.ok) throw new ReleaseRefused("invalid-manifest", { path: parsed.error.path, message: parsed.error.message });
  const digest = parseSha256(sha256(new TextEncoder().encode(text)));
  if (!digest.ok) throw new ReleaseRefused("invalid-manifest", { message: digest.error.message });
  const body = new TextEncoder().encode(text);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "artifact-manifest.json"), body);
  return { digest: digest.value, name: releaseNameFor(digest.value), manifest: parsed.value, bytes: body };
}
