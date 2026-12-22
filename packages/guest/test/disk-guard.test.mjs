import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import test from "node:test";
import { growingSpace } from "../src/disk-guard.ts";

const GiB = 2 ** 30;

/** Stand-ins for guests whose QEMU obeys only after the handshake. Each has a real file as its disk. */
async function growingHost(t) {
  let clock = 0;
  const directory = await mkdtemp(join(tmpdir(), "fabric-growing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(performance, "now", () => clock);
  const host = { free: 100 * GiB, readable: true, reclaim: async () => {} };
  const space = growingSpace(10 * GiB, () => {
    if (!host.readable) throw new Error("no reading");
    return host.free;
  }, () => host.reclaim());
  return Object.assign(host, {
    async guest(name, { answers = true } = {}) {
      const file = await open(join(directory, name), "w");
      const [channel, vm] = duplexPair();
      let ready = false;
      const guest = { running: true, ended: 0,
        turn(running) {
          if (guest.running === running || vm.writableEnded || vm.destroyed) return;
          guest.running = running;
          vm.write(`{"event":"${running ? "RESUME" : "STOP"}"}\n`);
        },
        /** QEMU goes away: its last message is cut short, or commands it never read reset the channel. */
        dies(how) {
          if (how === "mid-message") vm.end('{"event":"ST');
          else channel.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
        },
        async writes(mib) { await file.write(Buffer.alloc(mib * 2 ** 20, 1)); await file.sync(); },
      };
      createInterface({ input: vm }).on("line", line => {
        const { execute } = JSON.parse(line);
        if (!answers || vm.writableEnded) return;
        if (execute === "qmp_capabilities") ready = true;
        else if (ready && execute === "stop") guest.turn(false);
        else if (ready && execute === "cont") guest.turn(true);
        vm.write(ready ? '{"return":{}}\n' : '{"error":{"class":"CommandNotFound"}}\n');
      });
      const unwatch = space.watch(file.fd, channel, { paused() {}, end() { guest.ended++; unwatch(); } });
      vm.write('{"QMP":{}}\n');
      t.after(async () => { unwatch(); await file.close(); });
      return guest;
    },
    async wait(ms) {
      for (let at = 0; at < ms; at += 500) {
        clock += 500;
        t.mock.timers.tick(500);
        for (let i = 0; i < 2; i++) await new Promise(resolve => setImmediate(resolve));
      }
    } });
}

test("a guest pauses while its host is short of disk space and resumes once there is room", async t => {
  const host = await growingHost(t);
  const guest = await host.guest("one");
  await host.wait(60_000);
  assert.equal(guest.running, true);
  host.free = 4 * GiB;
  await host.wait(1_000);
  assert.equal(guest.running, false);
  host.free = 6 * GiB;
  await host.wait(60_000);
  assert.equal(guest.running, false, "a little room does not start it again");
  host.free = 8 * GiB;
  await host.wait(1_000);
  assert.equal(guest.running, true);
  await host.wait(600_000);
  assert.equal(guest.ended, 0);
});

test("a guest QEMU paused for want of a block resumes too", async t => {
  const host = await growingHost(t);
  const guest = await host.guest("one");
  await host.wait(500);
  host.free = 0;
  guest.turn(false);
  await host.wait(5_000);
  assert.equal(guest.running, false);
  host.free = 20 * GiB;
  await host.wait(1_000);
  assert.equal(guest.running, true);
});

test("the guest that grew most ends after five minutes, and its neighbour goes on", async t => {
  const host = await growingHost(t);
  const large = await host.guest("large");
  await large.writes(12);
  const small = await host.guest("small");
  const greedy = await host.guest("greedy");
  await host.wait(1_000);
  await small.writes(1);
  await greedy.writes(8);
  host.free = 4 * GiB;
  await host.wait(299_000);
  assert.deepEqual([large, small, greedy].map(guest => [guest.running, guest.ended]), [[false, 0], [false, 0], [false, 0]]);
  await host.wait(5_000);
  assert.deepEqual([large.ended, small.ended, greedy.ended], [0, 0, 1], "a large disk that did not grow is not to blame");
  host.free = 12 * GiB;
  await host.wait(600_000);
  assert.deepEqual([large, small].map(guest => [guest.running, guest.ended]), [[true, 0], [true, 0]]);
});

test("without room the next guest ends five minutes after the last one", async t => {
  const host = await growingHost(t);
  const guests = [await host.guest("one"), await host.guest("two")];
  await guests[1].writes(1);
  host.free = 1 * GiB;
  await host.wait(305_000);
  assert.deepEqual(guests.map(guest => guest.ended), [0, 1]);
  await host.wait(290_000);
  assert.deepEqual(guests.map(guest => guest.ended), [0, 1]);
  await host.wait(20_000);
  assert.deepEqual(guests.map(guest => guest.ended), [1, 1]);
});

test("a failed reading of the free space changes nothing, and the next good one counts", async t => {
  const host = await growingHost(t);
  const guest = await host.guest("one");
  host.readable = false;
  host.free = 0;
  await host.wait(600_000);
  assert.deepEqual([guest.running, guest.ended], [true, 0]);
  host.readable = true;
  await host.wait(1_000);
  assert.equal(guest.running, false);
});

for (const how of ["mid-message", "with a command unread"]) {
  test(`a QEMU that dies ${how} leaves the provider and the other guests alone`, async t => {
    const host = await growingHost(t);
    const dying = await host.guest("dying"), other = await host.guest("other");
    host.free = 4 * GiB;
    await host.wait(500);
    dying.dies(how);
    await host.wait(1_000);
    assert.equal(other.running, false);
    host.free = 20 * GiB;
    await host.wait(1_000);
    assert.equal(other.running, true);
  });
}

test("a guest whose QEMU never answers still ends after five minutes without room", async t => {
  const host = await growingHost(t);
  const guest = await host.guest("silent", { answers: false });
  host.free = 1 * GiB;
  await host.wait(299_000);
  assert.equal(guest.ended, 0);
  await host.wait(5_000);
  assert.equal(guest.ended, 1);
});

test("the host gives up what it can fetch again before it pauses a guest", async t => {
  const host = await growingHost(t);
  const guest = await host.guest("one");
  let paused = false;
  host.reclaim = async () => { host.free = 20 * GiB; };
  host.free = 8 * GiB;
  for (let i = 0; i < 4; i++) {
    await host.wait(500);
    paused ||= !guest.running;
  }
  assert.deepEqual([host.free, paused], [20 * GiB, false]);
  host.reclaim = async () => { throw new Error("nothing left"); };
  host.free = 4 * GiB;
  await host.wait(1_000);
  assert.equal(guest.running, false, "without more to give up it pauses");
});
