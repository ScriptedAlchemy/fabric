import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";

const addon = createRequire(import.meta.url)(join(process.env.UNKERNEL_BUILD_DIR, "node/native",
  process.platform + "-" + process.arch, "pager.node"));
const rounds = 160;
const wasmPage = 65536;
function memoryFor(fresh) {
  const size = fresh ? rounds : 1;
  return new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
}
function wordIndex(i, fresh) {
  return fresh ? (i * 37 % rounds) * wasmPage / Int32Array.BYTES_PER_ELEMENT : 0;
}

if (process.send) {
  const [, , port, mode, scenario] = process.argv;
  const fresh = scenario === "fresh";
  const seed = fresh && mode !== "off" ? once(process, "message") : undefined;
  const memory = memoryFor(fresh), word = new Int32Array(memory.buffer);
  const socket = connect(Number(port), "127.0.0.1");
  await once(socket, "connect");
  socket.pause();
  socket._handle.readStop();
  const restored = seed ? Buffer.from((await seed)[0], "base64") : null;
  const pager = addon.attach(memory, socket._handle.fd, false, false, true, false, false, 2, false, mode !== "off", restored, mode);
  const auditedVisits = [];
  process.send("ready");
  for (let i = 0; i < rounds; ++i) {
    await once(process, "message");
    const index = wordIndex(i, fresh);
    assert.equal(Atomics.load(word, index), 2 * i);
    if (fresh && mode === "logistic" && pager.stats().ownershipAuditsSelected > auditedVisits.length) auditedVisits.push(i);
    Atomics.store(word, index, 2 * i + 1);
    process.send("wrote");
  }
  await once(process, "message");
  assert.throws(() => pager.stats(true, 101), RangeError);
  const stats = pager.stats(true, 5);
  if (!fresh) assert.deepEqual(stats.hottest, [[0, stats.readFaults, stats.writeFaults]]);
  assert.equal(stats.readFaults, rounds);
  assert.equal(stats.faultedPages, fresh ? rounds : 1);
  assert.deepEqual(pager.stats(true).faults, []);
  process.send({ stats, auditedVisits });
  await pager.close();
  socket.destroy();
  process.disconnect();
} else {
  const caps = addon.probe();
  for (const [scenario, mode] of [["repeated", "observe"], ["repeated", "logistic"], ["fresh", "logistic"], ["fresh", "observe"], ["fresh", "off"]]) {
    const fresh = scenario === "fresh";
    test("native ownership feedback for " + mode + " on " + scenario + " pages", { skip: !(caps.userfaultfd || caps.darwinFaults), timeout: 30000 }, async t => {
      const memory = memoryFor(fresh), word = new Int32Array(memory.buffer);
      const server = createServer({ pauseOnConnect: true }).listen(0, "127.0.0.1");
      t.after(() => server.close());
      await once(server, "listening");
      const connected = once(server, "connection");
      const child = fork(fileURLToPath(import.meta.url), [String(server.address().port), mode, scenario], { execArgv: [] });
      const ready = once(child, "message");
      const exited = once(child, "exit");
      t.after(() => { if (child.exitCode === null) child.kill(); });
      const [socket] = await connected;
      t.after(() => socket.destroy());
      const seedRequired = fresh && mode !== "off";
      const pager = seedRequired ? addon.attach(memory, socket._handle.fd, true, false, true, false, false, 2, false, true, null, "observe")
        : addon.attach(memory, socket._handle.fd, true);
      if (seedRequired) {
        const seed = pager.exportModel();
        // The empty native checkpoint has zero page scores. Bias all first reads above the eligibility threshold.
        seed.writeFloatLE(12, 40);
        seed.writeUInt32LE(crc32(seed.subarray(0, -4)), seed.length - 4);
        child.send(seed.toString("base64"));
      }
      assert.equal((await ready)[0], "ready");
      for (let i = 0; i < rounds; ++i) {
        const index = wordIndex(i, fresh);
        Atomics.store(word, index, 2 * i);
        const wrote = once(child, "message");
        child.send("read then write");
        assert.equal((await wrote)[0], "wrote");
        if (fresh || i % 2 === 0) assert.equal(Atomics.load(word, index), 2 * i + 1);
      }
      // Finish the last exclusive episode before sampling the secondary.
      Atomics.store(word, 0, 2 * rounds);
      const measured = once(child, "message");
      child.send("report");
      const [{ stats, auditedVisits }] = await measured;
      await pager.close();
      assert.deepEqual(await exited, [0, null]);
      if (fresh) {
        const held = { logistic: rounds / 4, observe: rounds, off: 0 }[mode];
        if (mode === "logistic") {
          assert.deepEqual(auditedVisits.map(i => Math.floor(i / 4)), Array.from({length: rounds / 4}, (_, k) => k));
          t.diagnostic("held-back visits at each position in a block: " + [0, 1, 2, 3].map(n => auditedVisits.filter(i => i % 4 === n).length).join(", "));
        }
        assert.equal(stats.ownershipPredictions, mode === "logistic" ? rounds - held : 0);
        assert.equal(stats.ownershipAuditsSelected, held);
        assert.equal(stats.ownershipAudited, held);
        assert.equal(stats.ownershipCorrect, held);
        assert.equal(stats.writeFaults, mode === "off" ? rounds : held);
        assert.equal(stats.ownershipMlTrainingCount, held);
        return;
      }
      assert.ok(stats.ownershipAuditedUpgrades > 0);
      assert.equal(stats.ownershipAuditedUpgrades, stats.ownershipCorrect);
      assert.ok(stats.ownershipAuditedUpgradeNs > 0 && stats.ownershipAuditedUpgradeNs <= stats.waitNs);
      if (mode === "observe") assert.equal(stats.ownershipPredictions, 0);
      else assert.ok(stats.ownershipEarlyReadRecalls > 0 && stats.ownershipEarlyWriteRecalls > 0);
      assert.equal(stats.ownershipEarlyReadRecalls + stats.ownershipEarlyWriteRecalls, stats.ownershipPredictions);
    });
  }
}
