import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const addon = createRequire(import.meta.url)(join(process.env.UNKERNEL_BUILD_DIR, "node/native",
  process.platform + "-" + process.arch, "pager.node"));
const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
const word = new Int32Array(memory.buffer);
const rounds = 160;

if (process.send) {
  const socket = connect(Number(process.argv[2]), "127.0.0.1");
  await once(socket, "connect");
  socket.pause();
  socket._handle.readStop();
  const pager = addon.attach(memory, socket._handle.fd, false, false, true, false, false, 2, false, true, null, process.argv[3]);
  process.send("ready");
  for (let i = 0; i < rounds; ++i) {
    await once(process, "message");
    assert.equal(Atomics.load(word, 0), 2 * i);
    Atomics.store(word, 0, 2 * i + 1);
    process.send("wrote");
  }
  await once(process, "message");
  assert.throws(() => pager.stats(true, 101), RangeError);
  const stats = pager.stats(true, 5);
  assert.deepEqual(stats.hottest, [[0, stats.readFaults, stats.writeFaults]]);
  assert.equal(stats.readFaults, rounds);
  assert.equal(stats.faultedPages, 1);
  assert.deepEqual(pager.stats(true).faults, []);
  process.send(stats);
  await pager.close();
  socket.destroy();
  process.disconnect();
} else {
  const caps = addon.probe();
  for (const mode of ["observe", "logistic"]) {
    test("native ownership feedback for " + mode, { skip: !(caps.userfaultfd || caps.darwinFaults), timeout: 30000 }, async t => {
      const server = createServer({ pauseOnConnect: true }).listen(0, "127.0.0.1");
      t.after(() => server.close());
      await once(server, "listening");
      const connected = once(server, "connection");
      const child = fork(fileURLToPath(import.meta.url), [String(server.address().port), mode], { execArgv: [] });
      const ready = once(child, "message");
      const exited = once(child, "exit");
      t.after(() => { if (child.exitCode === null) child.kill(); });
      const [socket] = await connected;
      t.after(() => socket.destroy());
      const pager = addon.attach(memory, socket._handle.fd, true);
      assert.equal((await ready)[0], "ready");
      for (let i = 0; i < rounds; ++i) {
        Atomics.store(word, 0, 2 * i);
        const wrote = once(child, "message");
        child.send("read then write");
        assert.equal((await wrote)[0], "wrote");
        if (i % 2 === 0) assert.equal(Atomics.load(word, 0), 2 * i + 1);
      }
      // Finish the last exclusive episode before sampling the secondary.
      Atomics.store(word, 0, 2 * rounds);
      const measured = once(child, "message");
      child.send("report");
      const [stats] = await measured;
      await pager.close();
      assert.deepEqual(await exited, [0, null]);
      assert.ok(stats.ownershipAuditedUpgrades > 0);
      assert.equal(stats.ownershipAuditedUpgrades, stats.ownershipCorrect);
      assert.ok(stats.ownershipAuditedUpgradeNs > 0 && stats.ownershipAuditedUpgradeNs <= stats.waitNs);
      if (mode === "observe") assert.equal(stats.ownershipPredictions, 0);
      else assert.ok(stats.ownershipEarlyReadRecalls > 0 && stats.ownershipEarlyWriteRecalls > 0);
      assert.equal(stats.ownershipEarlyReadRecalls + stats.ownershipEarlyWriteRecalls, stats.ownershipPredictions);
    });
  }
}
