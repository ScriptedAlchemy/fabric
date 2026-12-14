// Measure one native guest over a real TLS mount on loopback. Run one mode per timed window.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { hostname, loadavg } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { requestFileGrant } from "@fabric/client/file-grants";
import { openPeerMount } from "@fabric/client/peer-mount";
import { parseExportName, parseJobId } from "@fabric/contract";
import { decodePeerPath, peerHeaderBytes, peerOperation } from "@fabric/contract/peer";
import { PeerSessions } from "@fabric/peer";
import { createFileExports } from "@fabric/provider/file-exports";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { stagingDirectory } from "../packages/cli/src/staging.ts";
import { nativeImageDir } from "../packages/cli/src/build-dir.ts";
import { nativeGuest } from "../packages/cli/src/local.ts";

const mode = process.argv[2];
assert.ok(mode === "mutable" || mode === "immutable", "Usage: node scripts/immutable-mount-bench.mjs mutable|immutable");
const signal = AbortSignal.timeout(120_000);
const immutable = mode === "immutable";
const execute = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
await using lifetime = new AsyncDisposableStack();
const dir = await mkdtemp(join(await stagingDirectory(fabricHome(), "immutable-mount-bench"), "run-"));
lifetime.defer(() => rm(dir, { recursive: true, force: true }));
const source = join(dir, "source");
const hashes = [];
for (let d = 0; d < 16; d++) {
  const subdir = `dir-${String(d).padStart(2, "0")}`;
  await mkdir(join(source, subdir), { recursive: true });
  for (let f = 0; f < 32; f++) {
    const filename = `file-${String(f).padStart(2, "0")}`;
    const bytes = Buffer.alloc(4096, d * 32 + f);
    await writeFile(join(source, subdir, filename), bytes);
    hashes.push(`${hash(bytes)}  /inputs/${subdir}/${filename}\n`);
  }
}
const expected = hash(hashes.join(""));
const [owner, reader] = await Promise.all([providerIdentity(join(dir, "owner")), providerIdentity(join(dir, "reader"))]);
const name = parseExportName("input");
const job = parseJobId(randomUUID());
assert.ok(name.ok && job.ok);
let address;
const home = join(dir, "owner");
const files = await createFileExports({ exporter: owner.id, home, origin: () => address.url, liveMembers: async () => new Set([owner.id, reader.id]), signal });
const counts = {};
let frameBytes = 0, dataBytes = 0;
const inbound = new PeerSessions({ key: owner, localLinks: [], admit: async id => id === reader.id,
  async handle(session, frame, body, stop) {
    const kind = frame.operation === peerOperation.path ? decodePeerPath(body).op
      : Object.keys(peerOperation).find(key => peerOperation[key] === frame.operation);
    counts[kind] = (counts[kind] ?? 0) + 1;
    const reply = await files.handlePeer(session, frame, body, stop);
    frameBytes += 2 * peerHeaderBytes + body.length + (reply.body?.length ?? 0);
    if (frame.operation === peerOperation.read) dataBytes += reply.body?.length ?? 0;
    return reply;
  },
});
const outbound = new PeerSessions({ key: reader, localLinks: [], admit: async () => false,
  async handle() { throw new Error("Unexpected call to mount reader"); },
});
const server = createServer({ ...owner, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" }, async (request, response) => {
  if (!await files.route(request, response, request.url)) response.writeHead(404).end();
});
server.on("upgrade", (request, socket, head) => { void inbound.accept(request, socket, head); });
lifetime.defer(async () => {
  outbound.close();
  inbound.close();
  server.closeAllConnections();
  await server[Symbol.asyncDispose]();
  await files.close();
});
server.listen(0, "127.0.0.1");
await once(server, "listening", { signal });
address = { id: owner.id, url: `https://127.0.0.1:${server.address().port}` };

const loadBefore = loadavg();
const rssBefore = process.memoryUsage().rss;
const started = performance.now();
const published = await files.publish({ name: name.value, mode: "ro", directory: source, allow: "enrolled", ttlMs: 120_000,
  ...(immutable && { snapshot: true }) });
const stagingMs = performance.now() - started;
const stagedDiskBytes = Number((await execute("du", ["-s", "-B1", join(home, "export-snapshots")])).stdout.split(/\s/)[0]);
const expectedGrant = { export: name.value, mode: "ro", job: job.value, ...(published.snapshot && { snapshot: published.snapshot }) };
const grant = await requestFileGrant(address, reader, { ...expectedGrant, audience: reader.id }, signal);
const fs = await openPeerMount(outbound, address, grant, expectedGrant, signal);
lifetime.defer(fs.close);

const passes = [];
let line = Promise.withResolvers(), pendingText = "";
const stdin = Promise.withResolvers();
const ran = nativeGuest(["/bin/sh", "-ec", `
set -o pipefail
printf 'ready %s\\n' "$(grep ' /inputs 9p ' /proc/mounts)"
while IFS= read -r pass; do
  ls -l /inputs/dir-* >/dev/null
  sha256sum /inputs/dir-*/* | sha256sum
done`], {
  cpus: 1, memoryMiB: 256, signal, exportMounts: [{ fs, guest: "/inputs", readOnly: true, immutable }],
  onStdin: stdin.resolve,
  onStdout(bytes) {
    pendingText += bytes.toString();
    const newline = pendingText.indexOf("\n");
    if (newline < 0) return;
    line.resolve(pendingText.slice(0, newline));
    pendingText = pendingText.slice(newline + 1);
  },
});
const exit = ran.then(result => { throw new Error(`Guest exited early with ${result.exitCode}. ${result.stderr}`); });
const ready = await Promise.race([line.promise, exit]);
assert.match(ready, /^ready .+ \/inputs 9p ro,/);
const mountOptions = ready.split(" ")[4];
const writer = await Promise.race([stdin.promise, exit]);
const startupMs = performance.now() - started;
for (let pass = 0; pass < 4; pass++) {
  const before = { ...counts };
  const priorFrameBytes = frameBytes, priorDataBytes = dataBytes;
  line = Promise.withResolvers();
  const start = performance.now();
  await writer.write(Buffer.from(`${pass}\n`));
  const digest = (await Promise.race([line.promise, exit])).split(/\s/)[0];
  assert.equal(digest, expected);
  passes.push({ pass, ms: performance.now() - start, digest,
    operations: Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, value - (before[key] ?? 0)])),
    peerFrameBytes: frameBytes - priorFrameBytes, fileReadBytes: dataBytes - priorDataBytes });
}
await writer.end();
const result = await ran;
assert.equal(result.exitCode, 0, result.stderr.toString());
const totalMs = performance.now() - started;
const manifest = JSON.parse(await readFile(join(nativeImageDir, "manifest.json"), "utf8"));
console.log(JSON.stringify({ mode, host: hostname(), loadBefore, loadAfter: loadavg(), protocol: fs.transfer("/inputs")?.protocol,
  snapshot: published.snapshot, mountOptions, kernelSha256: manifest.files[manifest.kernel].sha256, imageSha256: result.backend.nativeLinuxImage,
  stagingMs, stagedDiskBytes, startupMs, totalMs, timings: result.timings, rssBefore, rssAfter: process.memoryUsage().rss, passes }));
