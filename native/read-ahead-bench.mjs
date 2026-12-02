import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once, on } from "node:events";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect, createServer, Socket } from "node:net";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

// With RDMA, forward only the control socket via SSH and connect paging with scripts/rdma-link.py.
// Start the secondary first. Use trial ROLE SOCKET_DIR ADDON JSON for each one-connection RDMA bridge.
const pageBytes = 65536;
const wordsPerPage = pageBytes / 4;

function random(seed) {
  let state = seed || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

function orderFor(pattern, pages, seed) {
  const order = Uint32Array.from({ length: pages }, (_, i) => i);
  if (pattern === "permuted") {
    const next = random(seed);
    for (let i = pages - 1; i > 0; i--) {
      const j = next() % (i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
  return order;
}

function fill(words, entropy, seed) {
  const next = random(seed);
  if (entropy === "random") {
    for (let i = 0; i < words.length; i++) words[i] = next();
  } else {
    // Each page has a distinct header and repeated zero-filled body.
    words.fill(0);
    for (let i = 0; i < words.length; i += wordsPerPage) words[i] = next();
  }
}

function digest(buffer, order) {
  const bytes = Buffer.from(buffer);
  const hash = createHash("sha256");
  for (const page of order) hash.update(bytes.subarray(page * pageBytes, (page + 1) * pageBytes));
  return hash.digest("hex");
}

function plan(pages, pairs) {
  const trials = [];
  for (let pair = 0; pair < pairs; pair++) {
    // Rotate the four policies through every position; identical page order and payload per pair.
    const policies = [0, 1, 3, 2];
    for (let p = 0; p < 2; p++) {
      const pattern = (p + pair) % 2 ? "permuted" : "ordered";
      for (let e = 0; e < 2; e++) {
        const entropy = (e + pair) % 2 ? "random" : "low";
        for (let i = 0; i < policies.length; i++) {
          const policy = policies[(i + pair) % policies.length];
          trials.push({ pair, pattern, entropy, ahead: !!(policy & 1), compression: !!(policy & 2),
            seed: 0x1b873593 + pair, pages });
        }
      }
    }
  }
  return trials;
}

async function sample(role, addon, trial) {
  const { pattern, entropy, ahead, compression, seed, pages } = trial;
  const primary = role === "primary";
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
  const words = new Uint32Array(memory.buffer);
  const order = orderFor(pattern, pages, seed);
  assert.equal(new Set(order).size, pages);
  let sha256;
  if (primary) {
    fill(words, entropy, seed);
    sha256 = digest(memory.buffer, order);
  }
  const ctl = new Socket({ fd: 3, readable: true, writable: true });
  const input = createInterface({ input: ctl })[Symbol.asyncIterator]();
  const send = value => ctl.write(JSON.stringify(value) + "\n");
  async function read() {
    const line = await input.next();
    assert.equal(line.done, false, "Peer closed the control channel during a sample");
    return JSON.parse(line.value);
  }
  const options = [memory, 4, primary, ahead, true, compression];
  if (trial.maxReadAhead !== undefined && trial.maxReadAhead !== 2) options.push(false, trial.maxReadAhead);
  const pager = createRequire(import.meta.url)(addon).attach(...options);
  let elapsedMs;
  if (primary) {
    send({ trial, sha256 });
    const peer = await read();
    assert.equal(peer.sha256, sha256);
  } else {
    const start = await read();
    assert.deepEqual(start.trial, trial);
    const before = performance.now();
    sha256 = digest(memory.buffer, order);
    elapsedMs = performance.now() - before;
    assert.equal(sha256, start.sha256);
    send({ sha256 });
  }
  await pager.close();
  const { faults, ...stats } = pager.stats(true);
  const readFaults = faults.reduce((n, entry) => n + entry[1], 0);
  const writeFaults = faults.reduce((n, entry) => n + entry[2], 0);
  assert.equal(primary ? stats.sent : stats.received, pages);
  assert.equal(primary ? stats.received : stats.sent, 0);
  assert.equal(stats.compressionNegotiated, compression);
  const suffix = primary ? "Sent" : "Received";
  assert.equal(stats["compressed" + suffix] + stats["raw" + suffix], pages);
  const compressible = compression && entropy === "low";
  assert.equal(stats["compressed" + suffix], compressible ? pages : 0);
  if (compressible) assert.ok(stats["wireBytes" + suffix] < pages * pageBytes);
  else assert.equal(stats["wireBytes" + suffix], pages * pageBytes);
  assert.equal(writeFaults, 0);
  if (!ahead) assert.equal(stats.prefetched, 0);
  const usefulMiBps = primary ? undefined : pages * pageBytes / 1048576 * 1000 / elapsedMs;
  console.log(JSON.stringify({ role, host: hostname(), ...trial, elapsedMs, usefulMiBps,
    sha256, readFaults, writeFaults, ...stats }));
  ctl.destroy();
}

function rdmaWindowPlan() {
  const trials = [];
  for (let pair = 0; pair < 4; pair++) for (let i = 0; i < 4; i++) {
    const cell = (i + pair) % 4;
    for (const maxReadAhead of (cell % 2 ? [32, 2] : [2, 32])) {
      trials.push({ pair, seed: 0x1b873593 + pair, pattern: "ordered", entropy: cell < 2 ? "low" : "random",
        ahead: true, compression: Boolean(cell % 2), pages: 256, maxReadAhead, transport: "rdma" });
    }
  }
  return trials;
}

async function endpoints(dir, primary) {
  const location = await stat(dir);
  assert.ok(location.isDirectory() && location.uid === process.getuid() && !(location.mode & 0o077),
    "Use a private socket directory owned by the current user");
  return Promise.all(["control", "paging"].map(async name => {
    const path = join(dir, name);
    if (primary) return { async next() {
      const socket = connect(path);
      await once(socket, "connect");
      return socket;
    } };
    const server = createServer({ pauseOnConnect: true });
    const connections = on(server, "connection");
    server.listen(path);
    await once(server, "listening");
    return { server, async next() { return (await connections.next()).value[0]; } };
  }));
}

async function runTrials(role, dir, addon, trials) {
  assert.ok(["primary", "secondary"].includes(role));
  const sockets = await endpoints(dir, role === "primary");
  if (role === "secondary") console.error("Read-ahead benchmark ready", hostname());
  try {
    for (const trial of trials) {
      const stream = await Promise.all(sockets.map(s => s.next()));
      for (const s of stream) {
        s.pause();
        s._handle.readStop();
      }
      try {
        // A fresh process releases the native UFFD registration and Wasm mapping after each sample.
        const child = spawn(process.execPath, [process.argv[1], "sample", role, resolve(addon), JSON.stringify(trial)], {
          stdio: ["ignore", "inherit", "inherit", ...stream.map(s => s._handle.fd)],
        });
        const [code, signal] = await once(child, "exit");
        assert.equal(code, 0, "Sample exited with " + (signal ?? code));
      } finally { for (const s of stream) s.destroy(); }
    }
  } finally { for (const s of sockets) s.server?.close(); }
}

function parseTrial(json) {
  const trial = JSON.parse(json);
  assert.ok(trial.suite === undefined || trial.suite === "cold", "Only cold-read trials are supported");
  assert.ok(Number.isSafeInteger(trial.seed) && Number.isSafeInteger(trial.pages) && trial.pages >= 4);
  assert.ok(["ordered", "permuted"].includes(trial.pattern) && ["low", "random"].includes(trial.entropy));
  assert.ok(typeof trial.ahead === "boolean" && typeof trial.compression === "boolean");
  assert.ok(trial.maxReadAhead === undefined || (Number.isInteger(trial.maxReadAhead) && trial.maxReadAhead >= 2 && trial.maxReadAhead <= 32));
  return trial;
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "sample") {
  await sample(args[0], args[1], parseTrial(args[2]));
} else if (mode === "trial") {
  const [role, dir, addon, json] = args;
  await runTrials(role, dir, addon, [parseTrial(json)]);
} else if (mode === "--cases") {
  assert.equal(args[0], "rdma-window", "Expected rdma-window");
  for (const trial of rdmaWindowPlan()) console.log(JSON.stringify(trial));
} else if (mode === "--self-test") {
  for (const group of ["low", "random"]) {
    const a = new Uint32Array(16 * wordsPerPage), b = new Uint32Array(a.length);
    fill(a, group, 17);
    fill(b, group, 17);
    const order = orderFor("permuted", 16, 17);
    assert.equal(digest(a.buffer, order), digest(b.buffer, order));
    assert.notEqual(digest(a.buffer, order), digest(a.buffer, orderFor("ordered", 16, 17)));
    assert.equal(new Set(orderFor("permuted", 16, 17)).size, 16);
    assert.notDeepEqual(orderFor("permuted", 16, 17), orderFor("ordered", 16, 17));
    b[b.length - 1] ^= 1;
    assert.notEqual(digest(a.buffer, order), digest(b.buffer, order));
  }
  const all = plan(256, 4);
  assert.equal(new Set(all.map(t => JSON.stringify(t))).size, 64);
  for (const i of [0, 1, 2, 3]) {
    assert.equal(new Set(all.filter((_, j) => j % 4 === i).map(t => [t.ahead, t.compression].join())).size, 4);
  }
  for (const trial of rdmaWindowPlan()) parseTrial(JSON.stringify(trial));
  console.log("Validated payloads, digests, cold scans and RDMA windows");
} else {
  assert.ok(["primary", "secondary"].includes(mode),
    "Expected primary|secondary SOCKET_DIR PAGER_ADDON [pages=256] [pairs=4] [cold]");
  assert.ok(args[4] === undefined || args[4] === "cold", "Only cold-read trials are supported");
  const size = Number(args[2] ?? 256), pairs = Number(args[3] ?? 4);
  assert.ok(Number.isInteger(size) && size >= 4 && Number.isInteger(pairs) && pairs >= 1);
  await runTrials(mode, args[0], args[1], plan(size, pairs));
}
