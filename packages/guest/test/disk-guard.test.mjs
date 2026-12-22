import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import test from "node:test";
import { guardGrowingDisk } from "../src/disk-guard.ts";

const GiB = 2 ** 30;

/** A stand-in for QEMU's control channel: it obeys only after the handshake and reports each change of state. */
function guarded(t) {
  let clock = 0, ready = false;
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(performance, "now", () => clock);
  const [host, vm] = duplexPair();
  const guest = { free: 100 * GiB, running: true, ended: 0,
    turn(running) {
      if (guest.running === running) return;
      guest.running = running;
      vm.write(`{"event":"${running ? "RESUME" : "STOP"}"}\n`);
    },
    async wait(ms) {
      for (let at = 0; at < ms; at += 500) {
        clock += 500;
        t.mock.timers.tick(500);
        for (let i = 0; i < 2; i++) await new Promise(resolve => setImmediate(resolve));
      }
    } };
  createInterface({ input: vm }).on("line", line => {
    const { execute } = JSON.parse(line);
    if (execute === "qmp_capabilities") ready = true;
    else if (ready && execute === "stop") guest.turn(false);
    else if (ready && execute === "cont") guest.turn(true);
    vm.write(ready ? '{"return":{}}\n' : '{"error":{"class":"CommandNotFound"}}\n');
  });
  guardGrowingDisk(host, () => guest.free, () => { guest.ended++; });
  vm.write('{"QMP":{}}\n');
  return guest;
}

test("a guest pauses while its host is short of disk space and resumes once there is room", async t => {
  const guest = guarded(t);
  await guest.wait(60_000);
  assert.equal(guest.running, true);
  guest.free = 4 * GiB;
  await guest.wait(1_000);
  assert.equal(guest.running, false);
  guest.free = 6 * GiB;
  await guest.wait(60_000);
  assert.equal(guest.running, false, "a little room does not start it again");
  guest.free = 8 * GiB;
  await guest.wait(1_000);
  assert.equal(guest.running, true);
  await guest.wait(600_000);
  assert.equal(guest.ended, 0);
});

test("a guest QEMU paused for want of a block resumes too", async t => {
  const guest = guarded(t);
  await guest.wait(500);
  guest.free = 0;
  guest.turn(false);
  await guest.wait(5_000);
  assert.equal(guest.running, false);
  guest.free = 20 * GiB;
  await guest.wait(1_000);
  assert.equal(guest.running, true);
});

test("a guest that stays paused for five minutes is ended once", async t => {
  const guest = guarded(t);
  await guest.wait(500);
  guest.free = 1 * GiB;
  await guest.wait(299_000);
  assert.equal(guest.ended, 0);
  await guest.wait(60_000);
  assert.equal(guest.ended, 1);
});
