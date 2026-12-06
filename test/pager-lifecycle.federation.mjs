import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const addon = createRequire(import.meta.url)(join(process.env.UNKERNEL_BUILD_DIR, "node/native",
  process.platform + "-" + process.arch, "pager.node"));
const allocate = () => new WebAssembly.Memory({ initial: 256, maximum: 256, shared: true });
const descriptors = () => readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
const attach = (memory, socket, primary) => addon.attach(memory, socket._handle.fd,
  primary, false, true, false, false, 2, false, true, null, "observe");

if (!isMainThread) {
  const pager = attach(allocate(), { _handle: { fd: workerData.fd } }, true);
  // The peer never quiesces, so terminating this worker must cancel the close
  // callback instead of leaving an async handle or a dangling Pager pointer.
  pager.close();
  parentPort.postMessage("closing");
} else if (process.send) {
  const socket = connect(Number(process.argv[2]), "127.0.0.1");
  await once(socket, "connect");
  socket.pause();
  socket._handle.readStop();
  const memory = allocate();
  const before = descriptors();
  const pager = attach(memory, socket, false);
  const begin = once(process, "message");
  process.send("attached");
  const [expected] = await begin;
  const word = new Int32Array(memory.buffer, 0, 1);
  assert.equal(Atomics.load(word, 0), expected);
  Atomics.store(word, 0, expected + 1);
  const finish = once(process, "message");
  process.send("wrote");
  await finish;
  const release = once(process, "message");
  await pager.close();
  assert.equal(descriptors(), before, "secondary close must release every native descriptor");
  assert.throws(() => pager.residency(), /pager is closed/);
  assert.equal(pager.stats().transport, "socket");
  assert.ok(pager.exportModel().length);
  process.send("closed");
  await release;
  socket.destroy();
  process.disconnect();
} else {
  async function closePair(memory, expected, t) {
    const server = createServer({ pauseOnConnect: true }).listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");
    const connected = once(server, "connection");
    const child = fork(fileURLToPath(import.meta.url), [String(server.address().port)], { execArgv: [] });
    const exited = once(child, "exit");
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const message = () => Promise.race([once(child, "message"), exited.then(result => {
      throw new Error(`pager peer exited before replying: ${result}`);
    })]);
    const ready = message();
    const [socket] = await connected;
    t.after(() => socket.destroy());
    try {
      const before = descriptors();
      const pager = attach(memory, socket, true);
      assert.equal((await ready)[0], "attached");
      const wrote = message();
      child.send(expected);
      assert.equal((await wrote)[0], "wrote");
      assert.equal(Atomics.load(new Int32Array(memory.buffer, 0, 1), 0), expected + 1);
      const closed = message();
      child.send("finish");
      const closing = pager.close();
      assert.equal(pager.close(), closing, "concurrent closes share the handshake");
      await closing;
      assert.equal((await closed)[0], "closed");
      assert.equal(descriptors(), before, "primary close must release every native descriptor");
      assert.throws(() => pager.residency(), /pager is closed/);
      await pager.close();
      child.send("release");
      assert.deepEqual(await exited, [0, null]);
      return pager;
    } finally {
      socket.destroy();
      server.close();
      if (child.exitCode === null) child.kill();
    }
  }

  async function collected(refs) {
    for (let attempt = 0; attempt < 30; ++attempt) {
      // WeakRef targets stay alive until the next job after deref().
      await nextTurn();
      globalThis.gc();
      if (refs.every(ref => ref.deref() === undefined)) return;
    }
    assert.fail("released JavaScript wrappers were retained after repeated GC");
  }

  const caps = addon.probe();
  test("worker termination cancels a pending native close callback",
    { skip: !(caps.userfaultfd || caps.darwinFaults), timeout: 10000 }, async t => {
      const server = createServer({ pauseOnConnect: true }).listen(0, "127.0.0.1");
      t.after(() => server.close());
      await once(server, "listening");
      const connected = once(server, "connection");
      const peer = connect(server.address().port, "127.0.0.1");
      t.after(() => peer.destroy());
      await once(peer, "connect");
      const [socket] = await connected;
      t.after(() => socket.destroy());
      const before = descriptors();
      const worker = new Worker(new URL(import.meta.url), { workerData: { fd: socket._handle.fd }, execArgv: [] });
      t.after(() => worker.terminate());
      assert.equal((await once(worker, "message"))[0], "closing");
      assert.equal(await worker.terminate(), 1);
      assert.equal(descriptors(), before, "terminated worker must release its pager and loop descriptors");
    });

  test("native close releases guest resources and keeps detached profiling methods usable",
    { skip: !(caps.userfaultfd || caps.darwinFaults), timeout: 30000 }, async t => {
      assert.equal(typeof globalThis.gc, "function", "run native lifecycle coverage with --expose-gc");
      const weakMemory = [], snapshots = [];
      for (let cycle = 0; cycle < 3; ++cycle) {
        let memory = allocate();
        weakMemory.push(new WeakRef(memory), new WeakRef(memory.buffer));
        Atomics.store(new Int32Array(memory.buffer, 0, 1), 0, cycle * 2);
        // The same range must be registerable again while the closed handle is
        // retained for final receipts and ownership-model checkpoints.
        for (let reuse = 0; reuse < 2; ++reuse) {
          let pager = await closePair(memory, cycle * 2 + reuse, t);
          const model = pager.exportModel(), weights = pager.ownershipWeights();
          snapshots.push({ weak: new WeakRef(pager), methods: {
            stats: pager.stats, exportModel: pager.exportModel,
            ownershipWeights: pager.ownershipWeights, close: pager.close,
          }, model, weights });
          pager = undefined;
        }
        memory = undefined;
      }
      // These WeakRefs cover JavaScript wrappers; the fd/range reuse assertions
      // above cover the native resources, which do not retain those wrappers.
      await collected([...weakMemory, ...snapshots.map(snapshot => snapshot.weak)]);
      const weakMethods = [];
      for (const snapshot of snapshots) {
        assert.equal(snapshot.methods.stats(true, 5).transport, "socket");
        assert.deepEqual(snapshot.methods.exportModel(), snapshot.model);
        assert.deepEqual(snapshot.methods.ownershipWeights(), snapshot.weights);
        await snapshot.methods.close();
        weakMethods.push(...Object.values(snapshot.methods).map(method => new WeakRef(method)));
        snapshot.methods = undefined;
      }
      // Runs the native weak cleanup after all method references disappear;
      // environment cleanup must remain safe after that hook is removed.
      await collected(weakMethods);
    });
}
