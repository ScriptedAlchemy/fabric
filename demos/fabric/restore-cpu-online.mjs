// node demos/fabric/restore-cpu-online.mjs <node/mf-manifest.json> <static Linux aarch64 build of demos/workloads/threads.c> [--fabric]
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../federation/node.mjs";

const [source, workload, mode, leafDirectory] = process.argv.slice(2);
if (mode && mode !== "--fabric") throw new Error("Expected --fabric");
if (!source || !workload) throw new Error("Expected a CPU-online kernel manifest and guest threads executable");
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const machine = await loadNodeRemote(entry, "machine");
const fabric = mode === "--fabric";
const memoryMiB = 256;
const signal = AbortSignal.timeout(fabric ? 600_000 : 180_000);
const policy = { compression: "lz4" };
const transport = directory => ({ kind: "unix", directory });
if (leafDirectory) {
  await machine.join({ signal, fabric: { transport: transport(leafDirectory), maxMemoryMiB: memoryMiB, policy,
    onListening: () => process.send({ listening: true }) } });
  process.exit(0);
}
const program = new Uint8Array(await readFile(workload));
const hash = data => createHash("sha256").update(data).digest("hex");
const children = [];
const directory = fabric ? await mkdtemp(join(tmpdir(), "uk-restore-cpus-")) : undefined;
async function listen(name) {
  const path = join(directory, name);
  await mkdir(path, { mode: 0o700 });
  const child = fork(new URL(import.meta.url), [entry, workload, mode, path], { stdio: ["ignore", "inherit", "inherit", "ipc"], signal });
  const exited = once(child, "exit");
  children.push({ child, exited });
  await Promise.race([once(child, "message").then(([m]) => assert.equal(m.listening, true)),
    exited.then(([code]) => { throw new Error(`Secondary exited before listening (${code})`); })]);
  return transport(path);
}
async function boot(restore) {
  const options = restore ? { restore, signal } : { cpus: 3, memoryMiB, signal };
  if (fabric) {
    options.fabric = { primaryCpus: 1, members: [{ cpus: 1, transport: await listen(restore ? "restored" : "initial") }],
      reserve: [{ slot: "new", cpus: 1 }], policy, bootTimeoutMs: 240000 };
  } else if (!restore) options.onlineCpus = 2;
  return machine.boot(options);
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
  const added = fabric ? await vm.fabric.addLeaf({ slot: "new", transport: await listen("late"), signal }) : await vm.onlineCpu(2);
  const after = (await probe()).split("\n");
  assert.deepEqual(after, [token, before[1], "0-2", "0-2", "3 CPUs updated one heap counter to 3072"]);
  assert.equal(added.online, "0-2");
  let workers;
  if (fabric) {
    workers = (await vm.fabric.stats()).secondary.members.map(m => ({ member: m.member, cpus: m.stats.workerCpus }));
    assert.deepEqual(workers, [{ member: 1, cpus: [1] }, { member: 2, cpus: [2] }]);
  }
  const full = await checkpoint();
  vm = await machine.boot({ restore: full.decoded, signal });
  delete full.decoded;
  assert.equal(await probe(), after.join("\n"));
  await vm.stop();
  vm = undefined;
  for (const { exited } of children) assert.deepEqual(await exited, [0, null]);
  console.log(JSON.stringify({ mode: fabric ? "fabric" : "local", workers, workloadSha256: hash(program), offlineSnapshot: first, allOnlineSnapshot: full,
    guestPid: Number(pid), bootId: before[1], retainedInMemoryValue: token, present: after[2], before: before.slice(3),
    restored: before.slice(3), after: after.slice(3) }));
} finally {
  try { await vm?.stop(); }
  finally {
    for (const { child } of children) child.kill();
    await Promise.allSettled(children.map(c => c.exited));
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
