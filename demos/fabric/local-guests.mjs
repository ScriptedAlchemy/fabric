import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../federation/node.mjs";

const source = process.argv[2] ?? "dist/node/mf-manifest.json";
const manifest = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const machine = await loadNodeRemote(manifest, "machine");
const expected = createHash("sha256").update(Buffer.alloc(16 * 1024 * 1024)).digest("hex");

async function shell(vm, command, ...args) {
  const result = await vm.exec("sh", ["-ec", command, "layout", ...args], { timeout: 120000 });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.trim();
}

for (const count of [1, 2]) {
  const guests = [];
  const start = performance.now();
  try {
    const boots = await Promise.allSettled(Array.from({ length: count }, () => machine.boot()));
    for (const result of boots) if (result.status === "fulfilled") guests.push(result.value);
    for (const result of boots) if (result.status === "rejected") throw result.reason;
    const details = await Promise.all(guests.map(async (vm, index) => {
      const result = await shell(vm, 'echo "$1" >/tmp/layout-owner; cat /proc/sys/kernel/random/boot_id /sys/devices/system/cpu/online', String(index));
      const [bootId, online] = result.split("\n");
      assert.match(bootId, /^[a-f0-9-]{36}$/);
      assert.match(online, /^0(?:-\d+)?$/);
      return { bootId, online };
    }));
    const readyMs = performance.now() - start;
    assert.equal(new Set(details.map(g => g.bootId)).size, count);
    const from = performance.now();
    const output = await Promise.all(guests.map(vm => shell(vm,
      'dd if=/dev/zero bs=65536 count=256 2>/dev/null | sha256sum; cat /tmp/layout-owner')));
    const workloadMs = performance.now() - from;
    for (const [index, value] of output.entries()) assert.deepEqual(value.split(/\s+/), [expected, "-", String(index)]);
    if (count === 2) {
      await guests[1].stop();
      guests.pop();
      assert.equal(await shell(guests[0], "cat /tmp/layout-owner"), "0");
    }
    console.log(JSON.stringify({ host: hostname(), guests: count, readyMs, workloadMs, details, sha256: expected }));
  } finally {
    await Promise.all(guests.map(vm => vm.stop()));
  }
}
