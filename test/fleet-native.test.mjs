import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { enrolledPool } from "../packages/cli/src/membership.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";

const built = unixSocketUnavailable || (existsSync(new URL("../dist/node/mf-manifest.json", import.meta.url)) ? false : "needs a built checkout: run npm run build");
const native = await checkNative();
const bin = fileURLToPath(new URL("../packages/cli/src/main.ts", import.meta.url));

async function temporary(t, prefix) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

/** One loopback provider. `env` applies to the provider process only. */
async function fleet(t, env = {}, providerArgs = []) {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let fabric;
  try { fabric = await startLoopbackFleet(AbortSignal.timeout(90_000), providerArgs); }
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

function guest(backend, memoryMiB, where, seconds = 3) {
  return { isolation: "guest", where, backend, cpus: 1, memoryMiB, command: "sleep", args: [String(seconds)] };
}

async function scheduleObserved(pool, jobs) {
  const events = jobs.map(() => ({}));
  const outcomes = await pool.schedule(jobs, {
    deadlineMs: 20_000,
    onEvent(index, event) { events[index][event.type] = performance.now(); },
  });
  return { events, outcomes };
}

function assertOverlap(events) {
  assert.ok(events.every(event => event.booted && event.stopped), JSON.stringify(events));
  assert.ok(Math.max(...events.map(event => event.booted)) < Math.min(...events.map(event => event.stopped)),
    JSON.stringify(events));
}

const threeCores = availableParallelism() >= 3 ? false : "needs three available cores";

test("up and join advertise zero guest headroom with a floor above physical RAM, and a fleet run says so", { skip: built, timeout: 90_000 }, async t => {
  const { fabric, pool } = await fleet(t, {}, ["--memory-floor-mib", String(Math.ceil(totalmem() / 1048576) + 1)]);
  await fabric.join("fleet-2");
  await pool.registry.refresh();
  assert.deepEqual(pool.registry.list().map(view => [view.capabilities.name, view.offer.freeMemoryMiB, view.offer.freeGuestBudgetMiB > 0]),
    [["fleet-1", 0, true], ["fleet-2", 0, true]]);
  await assert.rejects(fabric.run(["run", "--preset", "fleet", "--deadline", "1s", "--", "uname", "-s"]), error => {
    assert.equal(error.code, 1);
    for (const name of ["fleet-1", "fleet-2"]) {
      assert.match(error.stderr, new RegExp(`${name} \\(ready\\): 0 MiB of live headroom above its memory floor for about \\d+ MiB`));
    }
    assert.match(error.stderr, /No provider admitted the job within the 1 s queue deadline/);
    return true;
  });
});

test("an enrolled Wasm provider runs three guests together and queues a guest that needs their RAM", {
  skip: built || threeCores, timeout: 90_000,
}, async t => {
  const { pool, capabilities } = await fleet(t, {}, ["--memory-budget-mib", "192"]);
  const where = { kind: "provider", id: capabilities.id };
  const jobs = Array.from({ length: 3 }, () => guest("wasm", 64, where));
  jobs.push(guest("wasm", 128, where, 0));
  const { events, outcomes } = await scheduleObserved(pool, jobs);
  assert.deepEqual(outcomes.map(run => [run.provider?.id, run.outcome.status, run.outcome.exitCode]),
    jobs.map(() => [capabilities.id, "done", 0]));
  assertOverlap(events.slice(0, 3));
  const stops = events.slice(0, 3).map(event => event.stopped).sort((a, b) => a - b);
  assert.ok(events[3].accepted > stops[1], JSON.stringify(events));
  assert.ok(outcomes.every(run => run.refusals.length === 0), JSON.stringify(outcomes.map(run => run.refusals)));
  await pool.registry.refresh();
  const [{ offer }] = pool.registry.list();
  assert.equal(capabilities.limits.capacitySlots, availableParallelism());
  assert.deepEqual([offer.freeSlots, offer.freeCores, offer.freeMemoryMiB], [availableParallelism(), availableParallelism(), 192]);
});

test("--max-jobs 1 advertises and restores serial admission on both up and join", { skip: built, timeout: 90_000 }, async t => {
  const { fabric, pool } = await fleet(t, {}, ["--max-jobs", "1", "--memory-budget-mib", "256"]);
  for (const invalid of ["0", "-1", "1.5", "9007199254740992"]) {
    await assert.rejects(fabric.run(["up", `--max-jobs=${invalid}`]), /--max-jobs must be a positive integer/);
  }
  await fabric.join("fleet-2");
  await pool.registry.refresh();
  const views = pool.registry.list();
  assert.deepEqual(views.map(view => view.capabilities.limits.capacitySlots), [1, 1]);
  const [seed, joined] = views;
  assert.deepEqual([seed.capabilities.name, joined.capabilities.name], ["fleet-1", "fleet-2"]);
  const where = { kind: "provider", id: joined.capabilities.id };
  const { events, outcomes } = await scheduleObserved(pool, Array.from({ length: 2 }, () => guest("wasm", 64, where, 0)));
  assert.deepEqual(outcomes.map(run => [run.provider.id, run.outcome.exitCode]), [[where.id, 0], [where.id, 0]]);
  assert.ok(events[0].stopped > events[0].booted && events[1].accepted > events[0].stopped, JSON.stringify(events));
});

test("an enrolled native provider runs several guests with independent deadlines", {
  skip: built || threeCores || (native.available ? false : native.reason), timeout: 90_000,
}, async t => {
  const { pool, capabilities } = await fleet(t);
  const where = { kind: "provider", id: capabilities.id };
  const jobs = [guest("native-vm", 256, where, 5), guest("native-vm", 256, where, 5),
    { ...guest("native-vm", 256, where, 60), timeoutMs: 4_000 }];
  const { events, outcomes } = await scheduleObserved(pool, jobs);
  assert.deepEqual(outcomes.slice(0, 2).map(run => [run.outcome.exitCode, run.outcome.receipt?.backend.kind]),
    [[0, "native-vm"], [0, "native-vm"]]);
  assertOverlap(events.slice(0, 2));
  assert.equal(outcomes[2].outcome.status, "lost");
  assert.match(outcomes[2].outcome.reason, /Job exceeded 4 s/);
  assert.ok(events[2].booted < Math.min(events[0].stopped, events[1].stopped), JSON.stringify(events));
  await pool.registry.refresh();
  const [{ offer }] = pool.registry.list();
  assert.equal(offer.freeSlots, capabilities.limits.capacitySlots);
  assert.equal(offer.freeCores, availableParallelism());
});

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

test("a fleet run writes a native guest's output as it arrives and in full", {
  skip: built || (native.available ? false : native.reason), timeout: 120_000,
}, async t => {
  const { fabric } = await fleet(t);
  // The outcome's captured copy stops at 1,048,576 characters. The command must not depend on it.
  const script = "echo first; sleep 4; head -c 1200000 /dev/zero | tr '\\0' x; echo; echo last";
  const client = spawn(process.execPath, [bin, "run", "--preset", "fleet", "--", "/bin/sh", "-c", script], {
    env: { ...process.env, FABRIC_HOME: fabric.home }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "", firstAt;
  client.stdout.setEncoding("utf8").on("data", text => { firstAt ??= performance.now(); stdout += text; });
  client.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  const code = await new Promise(resolve => client.once("close", resolve));
  const closedAt = performance.now();
  assert.equal(code, 0, stderr);
  assert.ok(stdout.startsWith("first\n"));
  assert.ok(closedAt - firstAt > 2_000, `the first output came ${Math.round(closedAt - firstAt)} ms before the command ended`);
  assert.equal(stdout.length, "first\n".length + 1_200_000 + "\nlast\n".length);
  assert.ok(stdout.endsWith("x\nlast\n"));
  assert.doesNotMatch(stderr, /truncated/);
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

  const flagged = await fabric.run(["run", "--preset", "fleet", "--cwd", "/tmp", "--env", "GREETING=hello", "--user", "65534", "--timeout", "1m", "--",
    "/bin/sh", "-c", 'echo "$GREETING $PWD $(id -u)"']);
  assert.equal(flagged.stdout, "hello /tmp 65534\n");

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

  // A guest above the wasm limit runs in the native VM with the CPUs and RAM it asked for, and is never offered to wasm.
  const big = await fabric.run(["run", "--preset", "fleet", "--cpus", "2", "--memory-mib", "4096", "--",
    "/bin/sh", "-c", "cat /sys/devices/system/cpu/online; awk '/MemTotal/ { print ($2 > 3500000) }' /proc/meminfo"]);
  assert.equal(big.stdout, "0-1\n1\n");
  assert.equal(receipt(big.stderr).backend.kind, "native-vm");
  await writeFile(jobs, JSON.stringify({ command: "true", backend: "wasm", memoryMiB: 4096 }) + "\n");
  const tooBig = await fabric.run(["batch", jobs, "--json", "--deadline", "1s"]).catch(error => error);
  const [refused] = tooBig.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(refused.outcome.status, "queued");
  assert.match(refused.outcome.reason[0].why, /wasm guest, which takes at most 2048 MiB/);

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
  await until(capabilities.limits.capacitySlots - 1, "The native job was not admitted");
  client.kill("SIGINT");
  assert.equal(await exited, 130);
  await until(capabilities.limits.capacitySlots, "The provider did not free its slot after cancellation");
});
