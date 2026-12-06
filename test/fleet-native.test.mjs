import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { enrolledPool } from "../packages/cli/src/membership.ts";

const built = existsSync(new URL("../dist/node/mf-manifest.json", import.meta.url)) ? false : "needs a built checkout: run npm run build";
const native = await checkNative();
const bin = fileURLToPath(new URL("../packages/cli/src/main.ts", import.meta.url));

async function temporary(t, prefix) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

/** One loopback provider. `env` applies to the provider process only. */
async function fleet(t, env = {}) {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let fabric;
  try { fabric = await startLoopbackFleet(AbortSignal.timeout(90_000)); }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  t.after(() => fabric[Symbol.asyncDispose]());
  const pool = await enrolledPool(fabric.home);
  await pool.registry.refresh();
  const [view] = pool.registry.list();
  assert.equal(view?.state, "ready");
  return { fabric, pool, capabilities: view.capabilities };
}

function receipt(stderr) {
  const line = stderr.split("\n").find(entry => entry.startsWith("fabric: receipt "));
  assert.ok(line, stderr);
  return JSON.parse(line.slice("fabric: receipt ".length));
}

test("a fleet job runs in Wasm and the receipt says why when the provider's native probe fails", { skip: built, timeout: 120_000 }, async t => {
  const empty = await temporary(t, "fabric-no-native-image-");
  const { fabric, capabilities } = await fleet(t, { FABRIC_NATIVE_IMAGE_DIR: empty });
  assert.deepEqual(capabilities.backends.map(backend => backend.kind), ["wasm"]);
  assert.equal(capabilities.unavailable[0]?.kind, "native-vm");
  assert.match(capabilities.unavailable[0].why, /manifest\.json/);

  const { stdout, stderr } = await fabric.run(["run", "--preset", "fleet", "--", "uname", "-s"]);
  assert.equal(stdout, "Linux\n");
  const { backend, fallback, decided } = receipt(stderr);
  assert.equal(backend.kind, "wasm");
  assert.equal(decided.backend, "provider-rule");
  assert.equal(fallback.from, "native-vm");
  assert.match(fallback.why, /manifest\.json/);
});

test("a fleet job runs in the provider's native VM, and jobs native-vm cannot run fall back to Wasm", {
  skip: built || (native.available ? false : native.reason), timeout: 120_000,
}, async t => {
  const { fabric, pool, capabilities } = await fleet(t);
  assert.deepEqual(capabilities.backends.find(backend => backend.kind === "native-vm"),
    { kind: "native-vm", cost: "native", hypervisor: native.hypervisor, nativeLinuxImage: native.imageDigest });

  const run = await fabric.run(["run", "--preset", "fleet", "--", "/bin/sh", "-c", "uname -s; cat /sys/devices/system/cpu/online"]);
  assert.equal(run.stdout, "Linux\n0\n");
  const ran = receipt(run.stderr);
  assert.deepEqual(ran.backend, capabilities.backends.find(backend => backend.kind === "native-vm"));
  assert.equal(ran.fallback, undefined);
  assert.equal(ran.placement.cpuList, "0");

  // Input, environment, working directory, user and exit status reach the native guest.
  const jobs = join(fabric.directory, "jobs.jsonl");
  await writeFile(jobs, [
    { command: "/bin/sh", args: ["-c", "cat; echo \" $LABEL $(pwd) $(id -u)\"; echo err >&2; exit 3"],
      input: "in", env: { LABEL: "env" }, cwd: "/tmp", user: 1000, memoryMiB: 256 },
    { command: "/bin/sh", args: ["-c", "echo small"], memoryMiB: 64 },
    { command: "true", backend: "native-vm", memoryMiB: 64 },
  ].map(job => JSON.stringify(job)).join("\n") + "\n");
  const batch = await fabric.run(["batch", jobs, "--json", "--deadline", "3s"]).catch(error => error);
  const [first, second, pinned] = batch.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual([first.outcome.status, first.outcome.exitCode, first.outcome.stdout, first.outcome.stderr],
    ["done", 3, "in env /tmp 1000\n", "err\n"]);
  assert.equal(first.outcome.receipt.backend.kind, "native-vm");
  assert.equal(second.outcome.stdout, "small\n");
  assert.equal(second.outcome.receipt.backend.kind, "wasm");
  assert.match(second.outcome.receipt.fallback.why, /at least 128 MiB/);
  // A job pinned to native-vm never falls back. The provider refuses it before acceptance.
  assert.equal(pinned.outcome.status, "queued");
  assert.ok(pinned.refusals.some(refusal => /native-vm guest needs at least 128 MiB/.test(refusal.why)), JSON.stringify(pinned));

  // A mounted Fabric export needs the Wasm guest.
  const shared = await temporary(t, "fabric-native-share-");
  await writeFile(join(shared, "hello"), "hello");
  const share = spawn(process.execPath, [bin, "share", shared, "--as", "fixtures", "--mode", "ro"], {
    env: { ...process.env, FABRIC_HOME: fabric.home }, stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { share.kill("SIGTERM"); });
  await new Promise((resolve, reject) => {
    let published = "";
    share.stdout.setEncoding("utf8").on("data", chunk => {
      published += chunk;
      if (published.includes("Mount grants are issued to")) resolve();
    });
    share.once("exit", code => reject(new Error(`fabric share exited ${code}. ${published}`)));
  });
  const mounted = await fabric.run(["run", "--preset", "fleet", "--mount", "fixtures:/work:ro", "--", "cat", "/work/hello"]);
  assert.equal(mounted.stdout, "hello");
  const fellBack = receipt(mounted.stderr);
  assert.equal(fellBack.backend.kind, "wasm");
  assert.deepEqual(fellBack.fallback, { from: "native-vm", why: "A native-vm guest cannot mount a Fabric export yet" });

  // Cancelling a native job stops its VM and frees the provider's slot.
  const client = spawn(process.execPath, [bin, "run", "--preset", "fleet", "--", "sleep", "60"], {
    env: { ...process.env, FABRIC_HOME: fabric.home }, stdio: "ignore",
  });
  const exited = new Promise(resolve => client.once("exit", (code, signal) => resolve(code ?? signal)));
  const freeSlots = () => pool.registry.refresh().then(() => pool.registry.list()[0].offer.freeSlots);
  const until = async (wanted, what) => {
    const deadline = Date.now() + 20_000;
    while (await freeSlots() !== wanted) {
      if (Date.now() > deadline) throw new Error(`${what} within 20 s`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  await until(0, "The native job was not admitted");
  client.kill("SIGINT");
  assert.equal(await exited, 130);
  await until(1, "The provider did not free its slot after cancellation");
});
