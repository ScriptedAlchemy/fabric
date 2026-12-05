// node demos/fabric/restore-cpu-online.mjs <node/mf-manifest.json> <static Linux aarch64 build of demos/workloads/threads.c>
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../federation/node.mjs";

const [source, workload, ...extra] = process.argv.slice(2);
if (!source || !workload || extra.length) throw new Error("Expected a CPU-online kernel manifest and guest threads executable");
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const machine = await loadNodeRemote(entry, "machine");
const memoryMiB = 256;
const signal = AbortSignal.timeout(180_000);
const program = new Uint8Array(await readFile(workload));
const hash = data => createHash("sha256").update(data).digest("hex");

async function boot(restore) {
  return machine.boot(restore ? { restore, signal } : { cpus: 3, onlineCpus: 2, memoryMiB, signal });
}

let vm;
async function shell(command, input) {
  const result = await vm.exec("sh", ["-ec", command], { user: "root", input, signal });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.trim();
}

try {
  vm = await boot();
  await shell("cat >/tmp/threads && chmod +x /tmp/threads", program);
  const service = `mkfifo /tmp/query /tmp/reply /tmp/started
sh -c 'token=$(cat /proc/sys/kernel/random/uuid); echo "$token" >/tmp/started; while read -r msg </tmp/query; do echo "$token" >/tmp/reply; done' </dev/null >/dev/null 2>&1 &
echo "$!"; cat /tmp/started`;
  const [pid, token] = (await shell(service)).split("\n");
  assert.match(pid, /^\d+$/);
  assert.match(token, /^[\da-f-]{36}$/);
  const probe = () => shell(`test -d /proc/${pid}
echo read >/tmp/query; cat /tmp/reply
cat /proc/sys/kernel/random/boot_id
cat /sys/devices/system/cpu/present /sys/devices/system/cpu/online
/tmp/threads all`);
  const before = (await probe()).split("\n");
  assert.equal(before[0], token);
  assert.deepEqual(before.slice(2), ["0-2", "0-1", "2 CPUs updated one heap counter to 2048"]);
  async function checkpoint() {
    const captured = await vm.snapshot({ stop: true });
    vm = undefined;
    const bytes = machine.encodeSnapshot(captured);
    const decoded = machine.decodeSnapshot(bytes);
    assert.equal(decoded.cpus, 3);
    return { decoded, snapshotSha256: hash(bytes), snapshotBytes: bytes.length };
  }
  const first = await checkpoint();
  vm = await boot(first.decoded);
  delete first.decoded;
  assert.equal(await probe(), before.join("\n"));
  const added = await vm.onlineCpu(2);
  const after = (await probe()).split("\n");
  assert.deepEqual(after, [token, before[1], "0-2", "0-2", "3 CPUs updated one heap counter to 3072"]);
  assert.equal(added.online, "0-2");
  const full = await checkpoint();
  vm = await machine.boot({ restore: full.decoded, signal });
  delete full.decoded;
  assert.equal(await probe(), after.join("\n"));
  await vm.stop();
  vm = undefined;
  console.log(JSON.stringify({ mode: "local", workloadSha256: hash(program), offlineSnapshot: first, allOnlineSnapshot: full,
    guestPid: Number(pid), bootId: before[1], retainedInMemoryValue: token, present: after[2], before: before.slice(3),
    restored: before.slice(3), after: after.slice(3) }));
} finally {
  await vm?.stop();
}
