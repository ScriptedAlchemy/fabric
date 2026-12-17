import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArtifactManifest, parseArtifactManifestJson, parseSha256, releaseNameFor } from "@fabric/contract";
import type { ArtifactCapability, ArtifactManifest, ReleaseName, Sha256 } from "@fabric/contract";
import { readReleaseBytes, releaseFiles, sha256, RELEASE_NAME_PLACEHOLDER } from "./bytes.ts";
import { readFederationManifest } from "./federation-manifest.ts";
import { ReleaseRefused } from "./refusal.ts";

export interface SealRequest {
  readonly publisher: string;
  readonly capabilities: Readonly<Record<string, ArtifactCapability>>;
  readonly kernels: readonly string[];
}

export interface SealedRelease {
  readonly digest: Sha256;
  readonly name: ReleaseName;
  readonly manifest: ArtifactManifest;
  readonly bytes: Uint8Array;
}

export async function sealRelease(directory: string, request: SealRequest): Promise<SealedRelease> {
  const metadata = parseArtifactManifest({ ...request, schema: 1, files: [] });
  if (!metadata.ok) throw new ReleaseRefused("invalid-manifest", { path: metadata.error.path, message: metadata.error.message });
  const { capabilities, kernels } = metadata.value;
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
  const text = JSON.stringify({
    ...metadata.value, files,
    capabilities: Object.fromEntries(Object.keys(capabilities).sort().map(id => [id, capabilities[id]])),
    kernels: [...kernels].sort(),
  });
  const parsed = parseArtifactManifestJson(text);
  if (!parsed.ok) throw new ReleaseRefused("invalid-manifest", { path: parsed.error.path, message: parsed.error.message });
  const body = new TextEncoder().encode(text);
  const digest = parseSha256(sha256(body));
  if (!digest.ok) throw new ReleaseRefused("invalid-manifest", { message: digest.error.message });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "artifact-manifest.json"), body);
  return { digest: digest.value, name: releaseNameFor(digest.value), manifest: parsed.value, bytes: body };
}
