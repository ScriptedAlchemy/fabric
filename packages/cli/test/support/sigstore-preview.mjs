import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { initializeCA, initializeCTLog } from "@sigstore/mock/dist/fulcio/index.js";
import { initializeTLog } from "@sigstore/mock/dist/rekor/index.js";

const ago = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
const ecKey = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const b64 = bytes => Buffer.from(bytes).toString("base64");

/**
 * A stand-in Sigstore: a Fulcio CA with a CT log and a Rekor log whose keys only this test trusts. `trustedRoot` is
 * the trusted_root.json a verifier loads, and `signBlob` returns the bundle `cosign sign-blob --bundle` writes for a
 * certificate naming `identity` and `issuer`.
 */
export async function testSigstore() {
  const ctlog = await initializeCTLog(ecKey());
  const ca = await initializeCA(ecKey(), ctlog);
  const rekor = "https://rekor.test.invalid";
  const tlog = await initializeTLog(rekor, ecKey());
  const logKey = (keyId, rawBytes, baseUrl = "https://ctfe.test.invalid") => ({
    baseUrl, hashAlgorithm: "SHA2_256", logId: { keyId: b64(keyId) },
    publicKey: { rawBytes: b64(rawBytes), keyDetails: "PKIX_ECDSA_P256_SHA_256", validFor: { start: ago } },
  });
  const trustedRoot = {
    mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1",
    tlogs: [logKey(createHash("sha256").update(tlog.publicKey).digest(), tlog.publicKey, rekor)],
    certificateAuthorities: [{
      subject: { organization: "sigstore.mock", commonName: "sigstore" }, uri: "https://fulcio.test.invalid",
      certChain: { certificates: [{ rawBytes: b64(ca.rootCertificate) }] }, validFor: { start: ago },
    }],
    ctlogs: [logKey(ctlog.logID, ctlog.publicKey)],
    timestampAuthorities: [],
  };

  async function signBlob(blob, { identity, issuer }) {
    const signer = ecKey();
    const certificate = Buffer.from(await ca.issueCertificate({
      publicKey: signer.publicKey.export({ format: "der", type: "spki" }),
      subjectAltName: identity,
      extensions: [{ oid: "1.3.6.1.4.1.57264.1.1", value: issuer, legacy: true }, { oid: "1.3.6.1.4.1.57264.1.8", value: issuer }],
    }));
    const signature = sign("sha256", blob, signer.privateKey);
    const digest = createHash("sha256").update(blob).digest();
    const pem = `-----BEGIN CERTIFICATE-----\n${certificate.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
    const logged = Object.values(await tlog.log({
      apiVersion: "0.0.1", kind: "hashedrekord",
      spec: { data: { hash: { algorithm: "sha256", value: digest.toString("hex") } }, signature: { content: b64(signature), publicKey: { content: b64(pem) } } },
    }))[0];
    const proof = logged.verification.inclusionProof;
    return {
      mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
      verificationMaterial: {
        certificate: { rawBytes: b64(certificate) },
        tlogEntries: [{
          logIndex: String(logged.logIndex), logId: { keyId: b64(Buffer.from(logged.logID, "hex")) },
          kindVersion: { kind: "hashedrekord", version: "0.0.1" }, integratedTime: String(logged.integratedTime),
          inclusionPromise: { signedEntryTimestamp: logged.verification.signedEntryTimestamp },
          inclusionProof: {
            logIndex: String(proof.logIndex), rootHash: b64(Buffer.from(proof.rootHash, "hex")), treeSize: String(proof.treeSize),
            hashes: [], checkpoint: { envelope: proof.checkpoint },
          },
          canonicalizedBody: logged.body,
        }],
        timestampVerificationData: {},
      },
      messageSignature: { messageDigest: { algorithm: "SHA2_256", digest: b64(digest) }, signature: b64(signature) },
    };
  }
  return { trustedRoot, signBlob };
}

const repository = "ScriptedAlchemy/fabric";
export const previewSigner = {
  identity: `https://github.com/${repository}/.github/workflows/unkernel.yml@refs/heads/main`,
  issuer: "https://token.actions.githubusercontent.com",
};

const fileServer = `
const { createServer } = require("node:http");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const root = process.argv[1];
const server = createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
  const body = path.includes("..") ? undefined : await readFile(join(root, path)).catch(() => undefined);
  response.writeHead(body ? 200 : 404).end(body);
}).listen(0, "127.0.0.1", () => console.log(server.address().port));
process.stdin.resume().on("end", () => process.exit(0));
`;

/**
 * A loopback stand-in for pkg.pr.new and the preview's GitHub release, served from `directory` by a child process so
 * a test may block on spawnSync while the CLI downloads. `FABRIC_PREVIEW_ORIGIN` points the CLI at it.
 */
export async function previewOrigin(t, directory) {
  const sigstore = await testSigstore();
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "trusted_root.json"), JSON.stringify(sigstore.trustedRoot));
  const child = spawn(process.execPath, ["-e", fileServer, directory], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.stdin.end());
  const [port] = await once(child.stdout.setEncoding("utf8"), "data");
  const origin = `http://127.0.0.1:${port.trim()}`;

  /**
   * Publishes `archives`, a map from package name to tarball, as the preview of `commit` with checksums signed by
   * `identity`. Each package in `tamper` is served with bytes other than the signed ones.
   */
  async function publish(commit, archives, { identity = previewSigner.identity, tamper = [], bundle = true } = {}) {
    const packages = join(directory, repository, "@fabric");
    const checksums = join(directory, repository, "releases", "download", `preview-${commit}`);
    await mkdir(packages, { recursive: true });
    await mkdir(checksums, { recursive: true });
    let sums = "";
    for (const [name, archive] of [...archives].sort(([a], [b]) => a.localeCompare(b))) {
      const bytes = await readFile(archive);
      sums += `${createHash("sha256").update(bytes).digest("hex")}  ./fabric-${name}-0.0.0-preview.${commit}.tgz\n`;
      await writeFile(join(packages, `${name}@${commit}`), tamper.includes(name) ? Buffer.concat([bytes, Buffer.from([0])]) : bytes);
    }
    await writeFile(join(checksums, "SHA256SUMS"), sums);
    const signature = join(checksums, "SHA256SUMS.sigstore.json");
    if (bundle) await writeFile(signature, JSON.stringify(await sigstore.signBlob(Buffer.from(sums), { identity, issuer: previewSigner.issuer })));
    else await rm(signature, { force: true });
  }
  return { origin, publish };
}
