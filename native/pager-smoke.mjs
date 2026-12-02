import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

// Connect the peer's mode-0700 socket directory with SSH local forwarding.
const [role, socketPath] = process.argv.slice(2);
assert.ok(["primary", "secondary"].includes(role),
  "Expected primary|secondary [UNIX_SOCKET_PATH], or provide the connected socket as fd 3");
async function pageSocket() {
  const directory = await stat(dirname(socketPath));
  assert.ok(directory.isDirectory() && directory.uid === process.getuid() && !(directory.mode & 0o077),
    "Use a private socket directory owned by the current user");
  if (role === "primary") {
    const socket = connect(socketPath);
    await once(socket, "connect");
    return socket;
  }
  const server = createServer({ pauseOnConnect: true });
  try {
    server.listen(socketPath, () => console.log("Listening", hostname()));
    return (await once(server, "connection"))[0];
  } finally {
    if (server.listening) server.close();
  }
}

const socket = socketPath ? await pageSocket() : undefined;
socket?.pause();
socket?._handle.readStop();
const primary = role === "primary";
const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
const words = new Int32Array(memory.buffer);
if (primary) {
  words[0] = 123;
  words[32768] = 456;
}
const { attach } = createRequire(import.meta.url)(process.env.UNKERNEL_PAGER_ADDON ?? "./pager.node");
const pager = attach(memory, socket?._handle.fd ?? 3, primary);
async function waitFor(index, expected) {
  const deadline = performance.now() + 15_000;
  while (Atomics.load(words, index) !== expected) {
    assert.ok(performance.now() < deadline, `Timed out at word ${index}`);
    await delay(1);
  }
}
try {
  if (primary) {
    await waitFor(49152, 1);
    assert.equal(words[0], 246);
    Atomics.store(words, 49152, 2);
  } else {
    assert.equal(words[0], 123);
    assert.equal(words[32768], 456);
    words[0] *= 2;
    Atomics.store(words, 49152, 1);
    await waitFor(49152, 2);
  }
  for (let i = 0; i < 100_000; i++) Atomics.add(words, 16384, 1);
  Atomics.store(words, primary ? 49153 : 49154, 1);
  await waitFor(primary ? 49154 : 49153, 1);
  assert.equal(Atomics.load(words, 16384), 200_000);
  assert.equal(words[32768], 456);
  const stats = pager.stats();
  assert.ok(stats.sent && stats.received && stats.invalidations);
  console.log(hostname(), "atomic sum 200000, guard 456", stats);
  await pager.close();
} finally {
  socket?.destroy();
}
