import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openSpan } from "../packages/cli/src/span-open.ts";

const agent = Buffer.from("stand-in agent");
const standIn = fileURLToPath(new URL("./fixtures/coherent-launcher.mjs", import.meta.url));

async function home(t, ...args) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-coherent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pid = join(directory, "pid");
  await writeFile(join(directory, "coherent.json"),
    JSON.stringify({ launcher: [process.execPath, standIn, pid, hash("sha256", agent), ...args] }));
  return { directory, launcherRuns: async () => {
    try { process.kill(Number(await readFile(pid, "utf8")), 0); return true; } catch { return false; }
  } };
}

const open = (directory, options = {}) => openSpan({ memory: "coherent", home: directory, agent: async architecture => {
  assert.equal(architecture, "arm64");
  return agent;
}, ...options });

test("a coherent session runs programs in its one guest and stops its launcher on close", async t => {
  const { directory, launcherRuns } = await home(t);
  const span = await open(directory);
  assert.equal(span.members.length, 1);
  const echoed = await span.run("/bin/cat", [], { stdin: "through the guest" });
  assert.deepEqual([echoed.exitCode, echoed.stdout], [0, "through the guest"]);
  assert.equal((await span.run("/bin/sh", ["-c", "exit 7"])).exitCode, 7);
  assert.ok(await launcherRuns());
  const report = await span.close();
  assert.equal(report.error, undefined);
  assert.equal(await launcherRuns(), false);
  assert.deepEqual(await readdir(join(directory, "staging")), []);
});

test("losing the coherent guest fails the running command, later commands and the session", async t => {
  const { directory } = await home(t, "lose");
  const span = await open(directory);
  const lost = await span.run("/bin/sh", ["-c", "sleep 30"]);
  assert.equal(lost.exitCode, null);
  assert.match(lost.error, /coherent guest was lost: its launcher ended with exit 1/);
  assert.match((await span.run("/bin/true")).error, /coherent guest was lost/);
  assert.match((await span.close()).error, /coherent guest was lost/);
});

test("cancelling a coherent session stops its launcher and removes its staging", async t => {
  const { directory, launcherRuns } = await home(t);
  const stop = new AbortController();
  const span = await open(directory, { signal: stop.signal });
  const running = span.run("/bin/sh", ["-c", "sleep 30"]);
  stop.abort(new Error("caller stopped"));
  await assert.rejects(running, /caller stopped/);
  await span.ended();
  assert.equal(await launcherRuns(), false);
  assert.deepEqual(await readdir(join(directory, "staging")), []);
});

test("coherent memory is refused, never replaced by separate guests", async t => {
  const unconfigured = await mkdtemp(join(tmpdir(), "fabric-coherent-"));
  t.after(() => rm(unconfigured, { recursive: true, force: true }));
  await assert.rejects(open(unconfigured), /No coherent-memory backend is configured.*does not substitute/);
  const { directory } = await home(t);
  for (const [name, value] of Object.entries({ providers: ["a"], origin: "a", cpus: 2, memoryMiB: 512, resources: "available",
    backend: "native-vm", image: "node", root: "/root.tar" })) {
    await assert.rejects(open(directory, { [name]: value }), new RegExp(`chooses its own infrastructure. Remove ${name}`));
  }
  await assert.rejects(open(directory, { mounts: [{ export: "data", at: "/data" }] }), /cannot mount/);
  await assert.rejects(open(directory, { network: "direct" }), /no direct networking/);
  await assert.rejects(open(directory, { memory: "shared" }), /memory must be coherent/);
  await assert.rejects(open((await home(t, "one-host")).directory), /did not join two hosts/);
  await assert.rejects(open(directory, { agent: async () => Buffer.from("another build") }), /different fabric-span agent/);
  await assert.rejects(open((await home(t, "refuse")).directory), /primary host refused: 10 MiB available/);
});

const python = spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 11))"]).status === 0;

test("the coherent launcher prefers a shared RoCEv2 link, then speed, and picks one shared core type", { skip: !python && "needs Python 3.11" }, () => {
  const directory = fileURLToPath(new URL("../native/coherent", import.meta.url));
  assert.ok(existsSync(join(directory, "run.py")));
  const script = `
import sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from run import shared_cores, shared_link
at = lambda address, prefix, mbps, rocev2=False: {"address": address, "prefix": prefix, "mbps": mbps, "rocev2": rocev2}
lan, cable = at("192.168.0.1", 24, 10000), at("10.0.0.1", 30, 200000)
assert shared_link({"addresses": [lan, cable]}, {"addresses": [at("192.168.0.2", 24, 10000), at("10.0.0.2", 30, 200000)]}) == (False, 200000, "10.0.0.1", "10.0.0.2")
rdma = at("10.0.2.1", 30, 100000, True)
assert shared_link({"addresses": [cable, rdma]}, {"addresses": [at("10.0.0.2", 30, 200000), at("10.0.2.2", 30, 100000, True)]}) == (True, 100000, "10.0.2.1", "10.0.2.2")
assert shared_link({"addresses": [cable, rdma]}, {"addresses": [at("10.0.0.2", 30, 200000), at("10.0.2.2", 30, 100000)]}) == (False, 200000, "10.0.0.1", "10.0.0.2")
assert shared_link({"addresses": [cable]}, {"addresses": [at("10.0.1.2", 30, 200000)]}) is None
args = types.SimpleNamespace(primary_cpus=2, peer_cpus=1)
fast, slow = {"cpus": [5, 6], "capacity": 1024}, {"cpus": [0, 1], "capacity": 700}
assert shared_cores({"cores": {"x": fast, "a": slow}}, {"cores": {"x": fast, "a": slow}}, args) == ([5, 6], [5, 6])
assert shared_cores({"cores": {"x": fast, "a": slow}}, {"cores": {"a": slow}}, args) == ([0, 1], [0, 1])
for other in ({"y": fast}, {}):
    try: shared_cores({"cores": {"x": fast}}, {"cores": other}, args)
    except RuntimeError as error: assert "core type" in str(error)
    else: raise AssertionError("mixed core types were accepted")
`;
  const run = spawnSync("python3", ["-c", script, directory], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});
