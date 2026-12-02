// One process per role. The directory runs next to the primary. Exchange lines
// are prefixed with the member name so links can negotiate independently.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../federation/node.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
const spec = JSON.parse(Buffer.from(encoded, "base64"));
const machine = await loadNodeRemote(pathToFileURL(resolve(spec.manifest ?? "dist/node/mf-manifest.json")), "machine");
const exchange = stdioExchange();
const link = ({ name, transport }) => ({ ...transport, exchange: (channel, coordinates) => exchange(name + "/" + channel, coordinates) });
const { policy, memoryMiB } = spec;
if (role === "member") {
  const result = await machine.join({ fabric: { transport: link(spec), policy, maxMemoryMiB: memoryMiB } });
  console.log("RESULT", JSON.stringify({ role, name: spec.name, stats: result.stats, receipts: result.receipts }));
} else {
  assert.equal(role, "primary");
  const start = performance.now();
  const restore = spec.restore ? machine.decodeSnapshot(await readFile(spec.restore)) : undefined;
  const vm = await machine.boot({ restore, cpus: spec.cpus, memoryMiB, fabric: { members: spec.members.map(m => ({ cpus: m.cpus, transport: link(m) })),
    primaryCpus: spec.primaryCpus, modelPath: spec.modelPath, policy, onOutput: bytes => process.stderr.write(bytes), bootTimeoutMs: 300000 } });
  try {
    const exec = async (cmd, args) => {
      const result = await vm.exec(cmd, args, { timeout: 300000 });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout.trim();
    };
    const online = await exec("cat", ["/sys/devices/system/cpu/online"]);
    const bootId = await exec("cat", ["/proc/sys/kernel/random/boot_id"]);
    assert.equal(online, "0-" + (spec.cpus - 1));
    console.log("RESULT", JSON.stringify({ role, phase: "boot", bootId, online, members: vm.fabric.members, wallMs: performance.now() - start }));
    if (spec.restore) {
      const expected = JSON.parse(await readFile(spec.restore + ".json", "utf8"));
      assert.equal(bootId, expected.bootId);
      assert.match(expected.pid, /^\d+$/);
      const reply = await exec("sh", ["-ec", 'test -d "/proc/$1"; echo get >/tmp/query; cat /tmp/reply', "resume", expected.pid]);
      assert.equal(reply, expected.answer);
      console.log("RESULT", JSON.stringify({ role, phase: "resumed", bootId, pid: expected.pid, answer: reply }));
    } else if (spec.save) {
      const command = `mkfifo /tmp/query /tmp/reply /tmp/ready
sh -c 'answer=$(cat /proc/sys/kernel/random/uuid); echo "$answer" >/tmp/ready; while read -r q </tmp/query; do echo "$answer" >/tmp/reply; done' </dev/null >/dev/null 2>&1 &
echo "$!"
cat /tmp/ready`;
      const [pid, answer] = (await exec("sh", ["-ec", command])).split("\n");
      assert.match(pid, /^\d+$/); assert.match(answer, /^[a-f0-9-]{36}$/);
      const snapshot = await vm.snapshot({ stop: true });
      await writeFile(spec.save, machine.encodeSnapshot(snapshot), { mode: 0o600, flag: "wx" });
      await writeFile(spec.save + ".json", JSON.stringify({ bootId, pid, answer }), { mode: 0o600, flag: "wx" });
      console.log("RESULT", JSON.stringify({ role, phase: "saved", bootId, pid, answer }));
    } else {
      await vm.mount("/inputs", { threads: new Uint8Array(await readFile(spec.threads)) }, { readOnly: true });
      const output = await exec("sh", ["-ec", "cp /inputs/threads /tmp/threads && chmod 700 /tmp/threads && /tmp/threads all"]);
      assert.equal(output, `${spec.cpus} CPUs updated one heap counter to ${1024 * spec.cpus}`);
      console.log("RESULT", JSON.stringify({ role, phase: "counter", output, stats: await vm.fabric.stats() }));
    }
  } finally { await vm.stop(); }
}
process.stdin.destroy();
