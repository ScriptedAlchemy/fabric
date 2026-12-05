import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const directory = resolve(process.env.UNKERNEL_BUILD_DIR);
const addon = createRequire(import.meta.url)(join(directory, "node/native", process.platform + "-" + process.arch, "pager.node"));
const bankRegions = 262144;
const regionBytes = 65536;
function allocate(banked) {
  const memories = (banked ? [bankRegions, 1] : [bankRegions]).map(regions =>
    new WebAssembly.Memory({ address: "i64", initial: BigInt(regions), maximum: BigInt(regions), shared: true }));
  const regions = bankRegions + Number(banked);
  function word(region, fromEnd = 4) {
    return new Int32Array(memories[Math.floor(region / bankRegions)].buffer,
      (region % bankRegions + 1) * regionBytes - fromEnd, 1);
  }
  return { memory: banked ? memories : memories[0], regions, last: regions - 1, word };
}

if (process.send) {
  const socket = connect(Number(process.argv[2]), "127.0.0.1");
  await once(socket, "connect");
  socket.pause();
  socket._handle.readStop();
  const { memory, regions, last, word } = allocate(process.argv[3] === "banked");
  const pager = addon.attach(memory, socket._handle.fd, false, false, true);
  const profile = pager.stats(true, 5, true).faultOffsets;
  if (process.platform === "darwin" && !profile) throw new Error("macOS pager did not return a fault-offset histogram");
  const finish = once(process, "message");
  assert.equal(Atomics.load(word(last, 8), 0), 0);
  Atomics.store(word(last), 0, 37);
  process.send("owned");
  await finish;
  if (profile) {
    const { rows, pageBytes, fetches } = pager.stats(true, 5, true).faultOffsets;
    const page = regions * regionBytes / pageBytes - 1;
    assert.equal(fetches, 1);
    assert.deepEqual(rows.sort((a, b) => a[1] - b[1]), [
      [page, pageBytes - 8, 1, 0, 1],
      [page, pageBytes - 4, 0, 1, 0],
    ]);
    assert.deepEqual(pager.stats(true, 5, true).faultOffsets.rows, []);
  }
  await pager.close();
  socket.destroy();
  process.disconnect();
} else {
  const { darwinFaults, userfaultfd } = addon.probe();
  for (const banked of [false, true]) {
    const layout = banked ? "16 GiB plus a one-page bank" : "one 16 GiB memory";
    test(`native pager reports distinct physical owners and offsets at the end of ${layout}`,
      { skip: !(darwinFaults || userfaultfd), timeout: 30000 }, async t => {
        const { memory, regions, last, word } = allocate(banked);
        Atomics.store(word(last - 1), 0, 41);
        const server = createServer({ pauseOnConnect: true }).listen(0, "127.0.0.1");
        t.after(() => server.close());
        await once(server, "listening");
        const connection = once(server, "connection");
        const child = fork(fileURLToPath(import.meta.url), [String(server.address().port), banked ? "banked" : "single"], { execArgv: [] });
        t.after(() => { if (child.exitCode === null) child.kill(); });
        const exit = once(child, "exit");
        const owned = once(child, "message");
        const [socket] = await connection;
        t.after(() => socket.destroy());
        if (banked) {
          const attach = banks => addon.attach(banks, socket._handle.fd, true);
          assert.throws(() => attach([]), /nonempty/);
          assert.throws(() => attach([memory[0], structuredClone(memory[0])]), /overlap/);
          assert.throws(() => attach([memory[0], memory[1].buffer]), /WebAssembly.Memory/);
        }
        const pager = addon.attach(memory, socket._handle.fd, true);
        assert.equal((await Promise.race([owned, exit]))[0], "owned");
        const bytes = pager.residency();
        const votes = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
        assert.equal(votes.length, regions);
        assert.equal(votes[last], 1);
        assert.equal(votes[last - 1], -1);
        assert.equal(votes[last % 65536], 0);
        assert.equal(Atomics.load(word(last), 0), 37);
        child.send("finish");
        await pager.close();
        assert.deepEqual(await exit, [0, null]);
      });
  }
}
