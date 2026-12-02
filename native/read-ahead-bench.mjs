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

const tilePages = 64;
const visits = tilePages / 2;
const policies = ["demand", "stride", "learned"];
const patterns = ["repeated", "novel", "changed", "rewritten"];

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

function learningPlan(tiles, pairs, suite = "learned") {
  const designs = suite === "context" ? ["ambiguous", "switched", "independent"] : patterns;
  const modes = suite === "context" ? ["learned", "context"] : policies;
  const cases = [];
  for (let pair = 0; pair < pairs; pair++) for (let p = 0; p < designs.length; p++) {
    const pattern = designs[(p + pair) % designs.length];
    for (let i = 0; i < modes.length; i++) {
      const policy = modes[(i + pair + p) % modes.length];
      cases.push({ suite, pair, pattern, policy, tiles, seed: 1140071481 + pair });
    }
  }
  return cases;
}

function contextualOrder({ seed, pattern, tiles }, epoch) {
  const perm = orderFor("permuted", tilePages, seed);
  const next = random((Math.imul(epoch + 1, 0x9e3779b1) ^ seed) >>> 0);
  const order = [];
  for (let decision = 0; decision < 9; decision++) {
    const origin = decision * 7;
    const incoming = next() >>> 31, unrelated = next() >>> 31;
    const choice = pattern === "independent" ? unrelated : incoming;
    const changed = pattern === "switched" && epoch >= tiles / 2;
    // A0/A1 -> common hub -> B0/B1. Only the incoming edge distinguishes its next target.
    order.push(perm[origin + incoming], perm[origin + 2], perm[origin + (changed ? 5 : 3) + choice]);
  }
  return Uint32Array.from(order, offset => epoch * tilePages + offset);
}

function learningOrder(trial, epoch) {
  if (trial.suite === "context") return contextualOrder(trial, epoch);
  const { seed, pattern, tiles } = trial;
  const key = pattern === "novel" ? (seed ^ Math.imul(epoch + 1, 0x9e3779b1)) >>> 0 : seed;
  const perm = orderFor("permuted", tilePages, key);
  const base = pattern === "rewritten" ? 0 : epoch * tilePages;
  // After the phase change the same anchors lead to a disjoint set of successor pages.
  const successor = pattern === "changed" && epoch >= tiles / 2 ? visits : visits / 2;
  return Uint32Array.from({ length: visits }, (_, i) =>
    base + perm[(i >>> 1) + (i % 2 ? successor : 0)]);
}

function version(words, seed, epoch) {
  for (let p = 0; p * wordsPerPage < words.length; p++)
    words[p * wordsPerPage] = (Math.imul(p + 1, 0x9e3779b1) ^ Math.imul(epoch + 1, 0x85ebca77) ^ seed) >>> 0;
}

async function learningSample(role, addon, trial) {
  const { seed, pattern, policy, tiles } = trial;
  const primary = role === "primary", rewrite = pattern === "rewritten";
  const visitsPerTile = learningOrder(trial, 0).length;
  const pages = tilePages * (rewrite ? 1 : tiles);
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
  const words = new Uint32Array(memory.buffer);
  // Keep oracle reads off the pager. Only the application touches the live mapping after attach.
  const oracle = primary && rewrite ? new Uint32Array(words.length) : null;
  const expected = [];
  if (primary) {
    version(words, seed, 0);
    if (rewrite) version(oracle, seed, 0);
    else for (let e = 0; e < tiles; e++) expected.push(digest(memory.buffer, learningOrder(trial, e)));
  }
  const ctrl = new Socket({ fd: 3, readable: true, writable: true });
  const input = createInterface({ input: ctrl })[Symbol.asyncIterator]();
  const send = value => ctrl.write(JSON.stringify(value) + "\n");
  async function read() {
    const result = await input.next();
    assert.equal(result.done, false, "Peer left during learned prediction trial");
    return JSON.parse(result.value);
  }
  const settings = [memory, 4, primary, policy === "stride", true, false, policy === "learned"];
  if (policy === "context") settings.push(2, true);
  const pager = createRequire(import.meta.url)(addon).attach(...settings);
  assert.ok(Number.isSafeInteger(pager.stats().learnedIssued), "Requires learned predictor counters");
  const epochs = [];
  if (primary) {
    send({ trial });
    for (let e = 0; rewrite && e < tiles; e++) {
      if (e) { version(words, seed, e); version(oracle, seed, e); }
      expected.push(digest(oracle.buffer, learningOrder(trial, e)));
      send({ version: e });
      const ack = await read();
      assert.equal(ack.version, e);
      assert.equal(ack.digest, expected[e]);
    }
    assert.deepEqual((await read()).digests, expected);
  } else {
    assert.deepEqual((await read()).trial, trial);
    for (let e = 0; e < tiles; e++) {
      if (rewrite) assert.equal((await read()).version, e);
      const order = learningOrder(trial, e);
      const initial = pager.stats();
      const start = performance.now();
      const sha256 = digest(memory.buffer, order);
      const elapsedMs = performance.now() - start;
      if (rewrite) {
        // Wait for already-issued requests; the next digest checks the version after owner writes.
        const deadline = performance.now() + 10000;
        while (pager.stats().prefetchInFlight) {
          assert.ok(performance.now() < deadline, "Timed out draining speculative grants");
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        send({ version: e, digest: sha256 });
      }
      const final = pager.stats();
      const counters = {};
      for (const key of ["received", "wireBytesReceived", "waitNs", "waited", "prefetched",
        "learnedIssued", "learnedLate", "learnedRevokedUnobserved"]) {
        assert.ok(Number.isSafeInteger(final[key]), "Missing pager counter " + key);
        counters[key] = final[key] - initial[key];
      }
      epochs.push({ e, sha256, elapsedMs, ...counters });
    }
    send({ digests: epochs.map(e => e.sha256) });
  }
  await pager.close();
  const { faults, ...stats } = pager.stats(true);
  const count = faults.reduce((n, [, reads, writes]) => n + (primary ? writes : reads), 0);
  assert.equal(stats.compressionNegotiated, false);
  assert.equal(stats.prefetchInFlight, 0);
  if (policy === "demand" || policy === "stride") assert.equal(stats.learnedIssued, 0);
  if (policy === "demand") assert.equal(stats.prefetched, 0);
  const transfers = primary ? stats.sent : stats.received;
  const demandPages = visitsPerTile * tiles;
  assert.ok(transfers >= demandPages, "A versioned cold page was not delivered");
  if (policy === "demand") assert.equal(transfers, demandPages);
  const timed = epochs.slice(tiles / 2);
  const elapsedMs = timed.reduce((sum, e) => sum + e.elapsedMs, 0);
  console.log(JSON.stringify({ role, host: hostname(), ...trial, pages, visits: visitsPerTile, demandPages, ...stats,
    ...(primary ? { writeFaults: count } : { epochs, readFaults: count, elapsedMs,
      usefulMiBps: timed.length * visitsPerTile * pageBytes / 1048576 * 1000 / elapsedMs }) }));
  ctrl.destroy();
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

const [mode, ...args] = process.argv.slice(2);
if (mode === "sample") {
  const trial = JSON.parse(args[2]);
  await (trial.suite === "learned" || trial.suite === "context" ? learningSample : sample)(args[0], args[1], trial);
} else if (mode === "trial") {
  const [role, dir, addon, json] = args;
  const t = JSON.parse(json);
  assert.ok(Number.isSafeInteger(t.seed));
  if (t.suite === "context") {
    assert.ok(Number.isSafeInteger(t.tiles) && t.tiles >= 4 && t.tiles % 2 === 0);
    assert.ok(["ambiguous", "switched", "independent"].includes(t.pattern) && ["learned", "context"].includes(t.policy));
  } else {
    assert.ok(Number.isSafeInteger(t.pages) && t.pages >= 4);
    assert.ok(["ordered", "permuted"].includes(t.pattern) && ["low", "random"].includes(t.entropy));
    assert.ok(typeof t.ahead === "boolean" && typeof t.compression === "boolean");
    assert.ok(t.maxReadAhead === undefined || (Number.isInteger(t.maxReadAhead) && t.maxReadAhead >= 2 && t.maxReadAhead <= 32));
  }
  await runTrials(role, dir, addon, [t]);
} else if (mode === "--cases") {
  assert.ok(["rdma-window", "context"].includes(args[0]), "Expected rdma-window or context");
  const trials = args[0] === "rdma-window" ? rdmaWindowPlan() : learningPlan(32, 4, "context");
  for (const trial of trials) console.log(JSON.stringify(trial));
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
  const learning = learningPlan(16, 4);
  assert.equal(new Set(learning.map(t => JSON.stringify(t))).size, 48);
  for (const t of learning) {
    const first = [...learningOrder(t, 0)];
    const after = [...learningOrder(t, 8)].map(x => x % tilePages);
    assert.equal(new Set(first).size, visits);
    assert.equal(new Set(after).size, visits);
    if (t.pattern === "repeated" || t.pattern === "rewritten") assert.deepEqual(after, first);
    if (t.pattern === "changed") {
      assert.deepEqual(after.filter((_, i) => i % 2 === 0), first.filter((_, i) => i % 2 === 0));
      assert.ok(after.filter((_, i) => i % 2).every(x => !first.includes(x)));
    }
    if (t.pattern === "novel") assert.notDeepEqual(after, first);
  }
  const contexts = learningPlan(32, 4, "context");
  assert.equal(contexts.length, 24);
  for (const trial of contexts) {
    const perm = orderFor("permuted", tilePages, trial.seed);
    const incoming = new Set(), observations = new Set();
    for (let e = 0; e < trial.tiles; e++) {
      const order = [...learningOrder(trial, e)].map(x => x - e * tilePages);
      assert.equal(new Set(order).size, 27);
      for (let j = 0; j < 9; j++) {
        const src = perm.indexOf(order[3*j]) - 7*j;
        const hub = perm.indexOf(order[3*j+1]) - 7*j;
        const dst = perm.indexOf(order[3*j+2]) - 7*j;
        assert.equal(hub, 2);
        incoming.add(src);
        observations.add(src + "/" + dst);
        if (trial.pattern !== "independent") assert.equal(dst, (trial.pattern === "switched" && e >= 16 ? 5 : 3) + src);
      }
    }
    assert.deepEqual([...incoming].sort(), [0, 1]);
    if (trial.pattern === "independent") assert.equal(observations.size, 4);
  }
  console.log("Validated payloads, digests, cold scans, repeated and context-dependent predictor controls");
} else {
  assert.ok(["primary", "secondary"].includes(mode),
    "Expected primary|secondary SOCKET_DIR PAGER_ADDON [pages (cold) or tiles (learned)] [pairs=4] [cold|learned|context]");
  const suite = args[4] ?? "cold";
  const size = Number(args[2] ?? (suite === "context" ? 32 : suite === "learned" ? 16 : 256)), pairs = Number(args[3] ?? 4);
  assert.ok(Number.isInteger(size) && size >= 4 && Number.isInteger(pairs) && pairs >= 1);
  assert.ok(suite === "cold" || (["learned", "context"].includes(suite) && size % 2 === 0));
  await runTrials(mode, args[0], args[1], suite === "cold" ? plan(size, pairs) : learningPlan(size, pairs, suite));
}
