import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { getTrustedRoot } from "@sigstore/tuf";
import { toSignedEntity, toTrustMaterial, Verifier } from "@sigstore/verify";

const repository = "ScriptedAlchemy/fabric";
const packages = ["application", "bench", "cli", "client", "contract", "guest", "peer", "provider"];
/** CI signs SHA256SUMS with GitHub Actions OIDC from this workflow on main. */
const previewSigner = {
  identity: `https://github.com/${repository}/.github/workflows/unkernel.yml@refs/heads/main`,
  issuer: "https://token.actions.githubusercontent.com",
};

interface PreviewSource {
  packageURL(name: string, commit: string): string;
  checksumsURL(file: string, commit: string): string;
  trustedRoot(cachePath: string, signal: AbortSignal): Promise<TrustedRoot>;
}

const published: PreviewSource = {
  packageURL: (name, commit) => `https://pkg.pr.new/${repository}/@fabric/${name}@${commit}`,
  checksumsURL: (file, commit) => `https://github.com/${repository}/releases/download/preview-${commit}/${file}`,
  trustedRoot: cachePath => getTrustedRoot({ cachePath }),
};

/**
 * Local preview tests serve the packages, the signed checksums and the Sigstore trusted root from one loopback
 * origin, as `scripts/pack.mjs` does for preview dependencies.
 */
function localSource(origin: string): PreviewSource {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(origin)) throw new Error("FABRIC_PREVIEW_ORIGIN must be a loopback origin for local preview tests.");
  return {
    packageURL: (name, commit) => `${origin}/${repository}/@fabric/${name}@${commit}`,
    checksumsURL: (file, commit) => `${origin}/${repository}/releases/download/preview-${commit}/${file}`,
    trustedRoot: async (_cachePath, signal) => TrustedRoot.fromJSON(JSON.parse(new TextDecoder().decode(await download(`${origin}/trusted_root.json`, signal)))),
  };
}

/**
 * Downloads the eight preview packages for `commit` into `staging/release` after checking that CI's Sigstore bundle
 * signs SHA256SUMS and that every package matches its signed checksum. Returns that directory for
 * `install.sh --release`.
 */
export async function downloadSignedPreview(commit: string, staging: string, signal: AbortSignal,
  source = process.env.FABRIC_PREVIEW_ORIGIN ? localSource(process.env.FABRIC_PREVIEW_ORIGIN) : published) {
  const sumsURL = source.checksumsURL("SHA256SUMS", commit);
  const bundleURL = source.checksumsURL("SHA256SUMS.sigstore.json", commit);
  const signed = (url: string) => download(url, signal).catch(error => {
    throw new Error(`Cannot read ${url}. CI publishes signed checksums only for previews it builds on main. ${error.message}`);
  });
  const [sums, bundle] = await Promise.all([signed(sumsURL), signed(bundleURL)]);
  const trustedRoot = await source.trustedRoot(join(staging, "sigstore"), signal).catch(error => {
    throw new Error(`Cannot read the Sigstore trusted root to check ${commit}. ${error.message}`);
  });
  let signer;
  try {
    const entity = toSignedEntity(bundleFromJSON(JSON.parse(new TextDecoder().decode(bundle))), Buffer.from(sums));
    signer = new Verifier(toTrustMaterial(trustedRoot)).verify(entity).identity;
  } catch (error) {
    throw new Error(`${bundleURL} is not a valid Sigstore signature of ${sumsURL}. ${error instanceof Error ? error.message : error}`);
  }
  if (signer?.subjectAlternativeName !== previewSigner.identity || signer.extensions?.issuer !== previewSigner.issuer) {
    throw new Error(`The checksums for ${commit} were signed by ${signer?.subjectAlternativeName} through ${signer?.extensions?.issuer}, not by ${previewSigner.identity} through ${previewSigner.issuer}.`);
  }
  const expected = parseChecksums(new TextDecoder().decode(sums), commit);
  const directory = join(staging, "release");
  await mkdir(directory);
  await Promise.all(packages.map(async name => {
    const file = `fabric-${name}-0.0.0-preview.${commit}.tgz`;
    const url = source.packageURL(name, commit);
    const bytes = await download(url, signal);
    if (createHash("sha256").update(bytes).digest("hex") !== expected.get(file)) {
      throw new Error(`@fabric/${name} from ${url} does not match its signed SHA-256 in ${sumsURL}.`);
    }
    await writeFile(join(directory, file), bytes, { flag: "wx" });
  }));
  return directory;
}

/** Reads `sha256sum ./*.tgz` output naming exactly the eight packages of `commit`. */
function parseChecksums(text: string, commit: string) {
  const expected = new Map<string, string>();
  const names = new Set(packages.map(name => `fabric-${name}-0.0.0-preview.${commit}.tgz`));
  for (const line of text.split("\n").slice(0, -1)) {
    const [, digest = "", file = ""] = /^([0-9a-f]{64}) {2}\.\/(\S+)$/.exec(line) ?? [];
    if (!names.has(file) || expected.has(file)) {
      throw new Error(`The signed checksums for ${commit} have an unexpected line: ${JSON.stringify(line)}.`);
    }
    expected.set(file, digest);
  }
  if (expected.size !== names.size || !text.endsWith("\n")) {
    throw new Error(`The signed checksums for ${commit} must list all eight packages.`);
  }
  return expected;
}

async function download(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
}
