// node demos/fabric/restore-cpu-online.mjs <node/mf-manifest.json> <static Linux aarch64 build of demos/cluster/threads.c>
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../federation/node.mjs";

const [source, workload] = process.argv.slice(2);
if (!source || !workload) throw new Error("Expected a CPU-online kernel manifest and guest threads executable");
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const machine = await loadNodeRemote(entry, "machine");
const program = new Uint8Array(await readFile(workload));
const hash = data => createHash("sha256").update(data).digest("hex");
const signal = AbortSignal.timeout(180_000);
let vm;
async function shell(command, input) {
  const result = await vm.exec("sh", ["-ec", command], { user: "root", input, signal });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.trim();
}
try {
  vm = await machine.boot({ cpus: 3, onlineCpus: 2, memoryMiB: 256, signal });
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
  const stopped = await vm.snapshot({ stop: true });
  vm = undefined;
  const encoded = machine.encodeSnapshot(stopped);
  const decoded = machine.decodeSnapshot(encoded);
  assert.equal(decoded.cpus, 3);
  vm = await machine.boot({ restore: decoded, signal });
  assert.equal(await probe(), before.join("\n"));
  const added = await vm.onlineCpu(2);
  const after = (await probe()).split("\n");
  assert.deepEqual(after, [token, before[1], "0-2", "0-2", "3 CPUs updated one heap counter to 3072"]);
  assert.equal(added.online, "0-2");
  console.log(JSON.stringify({ workloadSha256: hash(program), snapshotSha256: hash(encoded), snapshotBytes: encoded.length,
    guestPid: Number(pid), bootId: before[1], retainedInMemoryValue: token, present: after[2], before: before.slice(3),
    restored: before.slice(3), after: after.slice(3) }));
} finally {
  await vm?.stop();
}
