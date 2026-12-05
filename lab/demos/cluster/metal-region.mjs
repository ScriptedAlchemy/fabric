import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const pageSize = 65536, pages = 5;
const [role, socketPath, addonPath, manifestPath] = process.argv.slice(2);
const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
const region = Buffer.from(memory.buffer);
const page = (bytes, i) => bytes.subarray(i * pageSize, (i + 1) * pageSize);

function initial() {
  const bytes = Buffer.alloc(pages * pageSize, 0x2a);
  let state = 0x5a17c0de;
  for (let i = 2 * pageSize; i < 3 * pageSize; i += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes.writeUInt32LE(state >>> 0, i);
  }
  return bytes;
}

function mutate(bytes) {
  page(bytes, 1).fill(0x73);
  for (let i = 2 * pageSize; i < 3 * pageSize; i++) bytes[i] ^= 0xbd;
  bytes[3 * pageSize] = 0xf1;
}

function verifyMix(raw, compressed) {
  assert.ok(raw > 0 && compressed > 0, "Expected both raw and LZ4 page frames");
}

if (role === "primary") {
  assert.ok(socketPath && manifestPath,
    "primary <private UNIX socket> <Metal codec addon, or \"\" for the remote's own> <Node federation manifest URL or path>");
  const { loadNodeRemote, openMetalPageCodec } = await import("../../federation/node.mjs");
  const manifest = URL.canParse(manifestPath) ? new URL(manifestPath) : pathToFileURL(resolve(manifestPath));
  const provider = await loadNodeRemote(manifest, "memory");
  const codec = await openMetalPageCodec(manifest, addonPath || undefined);
  const expected = initial();
  expected.copy(region);
  mutate(expected);
  const stats = await provider.serveQuiescentMemory(memory, {
    socketPath: resolve(socketPath), pageSize, codec, signal: AbortSignal.timeout(30000),
  });
  assert.deepEqual(region, expected);
  assert.equal(stats.compressionNegotiated, true);
  verifyMix(stats.rawSent, stats.compressedSent);
  verifyMix(stats.rawReceived, stats.compressedReceived);
  console.log(JSON.stringify({ role, bytes: region.length, sha256: createHash("sha256").update(region).digest("hex"), ...stats }));
} else if (role === "secondary") {
  assert.ok(socketPath && addonPath, "secondary <private UNIX socket> <Linux pager addon>");
  const dir = await lstat(dirname(socketPath));
  assert.ok(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077), "Expected an owner-only directory");
  const server = createServer({ pauseOnConnect: true });
  const connection = once(server, "connection");
  server.listen(socketPath, () => console.log("Secondary ready"));
  const [socket] = await connection;
  server.close();
  socket._handle.readStop();
  try {
    const pager = require(resolve(addonPath)).attach(memory, socket._handle.fd, false, false, false, true);
    const expected = initial();
    for (const i of [0, 1, 2]) assert.deepEqual(page(region, i), page(expected, i));
    mutate(region);
    await pager.close();
    const stats = pager.stats();
    assert.equal(stats.compressionNegotiated, true);
    verifyMix(stats.rawSent, stats.compressedSent);
    verifyMix(stats.rawReceived, stats.compressedReceived);
    console.log(JSON.stringify({ role, ...stats }));
  } finally {
    socket.destroy();
  }
} else throw new Error("Expected primary or secondary");
