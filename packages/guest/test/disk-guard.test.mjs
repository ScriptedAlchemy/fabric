import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import test from "node:test";
import { guardGrowingDisk } from "../src/disk-guard.ts";

const GiB = 2 ** 30;

/** A stand-in for QEMU's control channel that answers stop and cont with their events. */
function guarded(t) {
  let clock = 0;
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(performance, "now", () => clock);
  const [host, vm] = duplexPair();
  const commands = [], ended = [];
  const event = name => vm.write(`{"event":"${name}"}\n`);
  vm.on("data", data => {
    for (const line of data.toString().trim().split("\n")) {
      const { execute } = JSON.parse(line);
      commands.push(execute);
      if (execute === "stop") event("STOP");
      if (execute === "cont") event("RESUME");
    }
  });
  const guard = { free: 100 * GiB, commands, ended, event,
    async wait(ms) {
      for (let at = 0; at < ms; at += 500) {
        clock += 500;
        t.mock.timers.tick(500);
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
      }
    } };
  guardGrowingDisk(host, () => guard.free, reason => ended.push(reason.message));
  vm.write('{"QMP":{}}\n');
  return guard;
}

test("a guest pauses while its host is short of disk space and resumes once there is room", async t => {
  const guard = guarded(t);
  await guard.wait(5_000);
  assert.deepEqual(guard.commands, ["qmp_capabilities"]);
  guard.free = 4 * GiB;
  await guard.wait(60_000);
  guard.free = 6 * GiB;
  await guard.wait(5_000);
  assert.deepEqual(guard.commands, ["qmp_capabilities", "stop"], "a little room does not start it again");
  guard.free = 8 * GiB;
  await guard.wait(5_000);
  assert.deepEqual(guard.commands, ["qmp_capabilities", "stop", "cont"]);
  assert.deepEqual(guard.ended, []);
});

test("a guest QEMU paused for want of a block resumes too", async t => {
  const guard = guarded(t);
  await guard.wait(500);
  guard.free = 0;
  guard.event("STOP");
  await guard.wait(5_000);
  assert.deepEqual(guard.commands, ["qmp_capabilities"]);
  guard.free = 20 * GiB;
  await guard.wait(1_000);
  assert.deepEqual(guard.commands, ["qmp_capabilities", "cont"]);
});

test("a guest that stays paused for five minutes is ended once, with the reason", async t => {
  const guard = guarded(t);
  await guard.wait(500);
  guard.free = 1 * GiB;
  await guard.wait(299_000);
  assert.deepEqual(guard.ended, []);
  await guard.wait(10_000);
  assert.equal(guard.ended.length, 1);
  assert.match(guard.ended[0], /1024 MiB of disk space left/);
});
