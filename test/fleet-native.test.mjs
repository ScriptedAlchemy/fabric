import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { checkNative } from "../packages/cli/src/local.ts";
import { localMembership } from "../packages/cli/src/local-membership.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { enrolledPool } from "../packages/cli/src/enrollment.ts";
import { publishExport } from "../packages/cli/src/share.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { jobReceipt } from "./job-receipt.mjs";

const built = unixSocketUnavailable || needsFederationBuild;
const native = await checkNative();

async function temporary(t, prefix) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function temporaryIn(t, parent, prefix) {
  const path = await mkdtemp(join(parent, prefix));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function enrolled(home) {
  const pool = await enrolledPool(home);
  await pool.registry.refresh();
  const [view] = pool.registry.list();
  assert.equal(view?.state, "ready");
  return { pool, capabilities: view.capabilities };
}

async function providerIn(t, root) {
  const membership = localMembership(root);
  t.after(() => membership.close());
  await membership.up("alone", {});
  const home = membership.home("alone");
  const fabric = { home, run: args => membership.call("alone", ...args) };
  return { fabric, ...await enrolled(home) };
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
  return { fabric, ...await enrolled(fabric.home) };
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
  await assert.rejects(fabric.run(["run", "--no-project", "--preset", "fleet", "--deadline", "1s", "--", "uname", "-s"]), error => {
    assert.equal(error.code, 1);
    for (const name of ["fleet-1", "fleet-2"]) {
      assert.match(error.stderr, new RegExp(`${name} \\(ready\\): 0 MiB of live headroom above its memory floor for about \\d+ MiB`));
    }
    assert.match(error.stderr, /No provider admitted the job within the 1 s queue deadline/);
    return true;
  });
});

test("up and join opt in to direct networking for mounted and unmounted Wasm jobs", { skip: built, timeout: 90_000 }, async t => {
  const { fabric, pool } = await fleet(t, {}, ["--allow-guest-network"]);
  await fabric.join("fleet-2");
  await pool.registry.refresh();
  const views = pool.registry.list().toSorted((a, b) => a.capabilities.name.localeCompare(b.capabilities.name));
  assert.deepEqual(views.map(view => [view.capabilities.name, view.capabilities.directNetworking]), [["fleet-1", true], ["fleet-2", true]]);
  const directory = await temporaryIn(t, fabric.directory, "network-input-");
  await writeFile(join(directory, "marker"), "mounted\n");
  const publication = await publishExport(fabric.home, { name: "network-input", directory, mode: "ro", allow: "enrolled", ttlMs: 60_000 });
  t.after(() => publication.response.destroy());

  const probe = "if grep -q '^[[:space:]]*eth0:' /proc/net/dev; then echo direct; else echo isolated; fi";
  const jobs = [
    { where: { kind: "provider", id: views[0].capabilities.id }, args: ["-ec", probe] },
    { where: { kind: "provider", id: views[1].capabilities.id }, network: "isolated", args: ["-ec", probe] },
    { where: { kind: "provider", id: views[0].capabilities.id }, network: "direct", args: ["-ec", probe] },
    { where: { kind: "provider", id: views[1].capabilities.id }, network: "direct",
      args: ["-ec", probe + "; cat /inputs/marker"], mounts: [{ export: "network-input", at: "/inputs", mode: "ro" }] },
  ].map(job => ({ isolation: "guest", backend: "wasm", command: "sh", cpus: 1, memoryMiB: 128, ...job }));
  const runs = await pool.schedule(jobs, { deadlineMs: 20_000, signal: t.signal });
  for (const { outcome } of runs) {
    assert.equal(outcome.status, "done", JSON.stringify(outcome));
    assert.equal(outcome.exitCode, 0, outcome.stderr);
  }
  assert.deepEqual(runs.map(({ outcome }) => [outcome.receipt.network, outcome.stdout]), [
    [undefined, "isolated\n"], ["isolated", "isolated\n"], ["direct", "direct\n"], ["direct", "direct\nmounted\n"],
  ]);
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
  const { fabric, pool } = await fleet(t, {}, ["--max-jobs", "1", "--memory-budget-mib", "256", "--max-runtime", "25h"]);
  for (const invalid of ["0", "-1", "1.5", "9007199254740992"]) {
    await assert.rejects(fabric.run(["up", `--max-jobs=${invalid}`]), /--max-jobs must be a positive integer/);
  }
  await fabric.join("fleet-2");
  await pool.registry.refresh();
  const views = pool.registry.list();
  assert.deepEqual(views.map(view => view.capabilities.limits.capacitySlots), [1, 1]);
  assert.deepEqual(views.map(view => view.capabilities.limits.maxSeconds), [90000, 90000]);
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
  const waiting = { isolation: "guest", where, backend: "native-vm", cpus: 1, memoryMiB: 256, command: "cat", args: [] };
  const jobs = [waiting, waiting, { ...waiting, timeoutMs: 20_000 }];
  const events = jobs.map(() => ({}));
  const inputs = [];
  const first = Promise.withResolvers();
  const batch = pool.schedule(jobs, {
    signal: t.signal,
    onStdin(index, writer) { inputs[index] = writer; },
    onEvent(index, event) { events[index][event.type] = performance.now(); },
    onSettled: first.resolve,
  });
  const expired = await Promise.race([first.promise, batch.then(runs => runs[0])]);
  assert.equal(expired.index, 2, JSON.stringify(expired.outcome));
  assert.ok(events.every(event => event.booted), JSON.stringify(events));
  await Promise.all([0, 1].map(async index => {
    await inputs[index].write(Buffer.from("still running"));
    await inputs[index].end();
  }));
  const outcomes = await batch;
  assert.deepEqual(outcomes.slice(0, 2).map(run => run.outcome.stdout), ["still running", "still running"]);
  assert.deepEqual(outcomes.slice(0, 2).map(run => [run.outcome.exitCode, run.outcome.receipt?.backend.kind]),
    [[0, "native-vm"], [0, "native-vm"]]);
  assertOverlap(events.slice(0, 2));
  assert.equal(outcomes[2].outcome.status, "lost");
  assert.match(outcomes[2].outcome.reason, /Job exceeded 20 s/);
  assert.ok(events[2].booted < Math.min(events[0].stopped, events[1].stopped), JSON.stringify(events));
  await pool.registry.refresh();
  const [{ offer }] = pool.registry.list();
  assert.equal(offer.freeSlots, capabilities.limits.capacitySlots);
  assert.equal(offer.freeCores, availableParallelism());
});

test("a fleet job runs in Wasm and the receipt names the provider's native probe failure", { skip: built, timeout: 120_000 }, async t => {
  const kvm = process.platform === "linux" ? await kvmUnavailable() : undefined;
  const empty = await temporary(t, "fabric-no-native-image-");
  const { fabric, capabilities } = await fleet(t, { FABRIC_NATIVE_IMAGE_DIR: empty });
  assert.deepEqual(capabilities.backends.map(backend => backend.kind), ["wasm"]);
  const [unavailable] = capabilities.unavailable;
  assert.equal(unavailable?.kind, "native-vm");
  if (kvm) assert.equal(unavailable.why, kvm);
  else assert.ok(unavailable.why.includes(join(empty, "manifest.json")), unavailable.why);
  t.diagnostic(unavailable.why);

  const { stdout, stderr } = await fabric.run(["run", "--no-project", "--preset", "fleet", "--", "uname", "-s"]);
  assert.equal(stdout, "Linux\n");
  const { backend, fallback, decided } = jobReceipt(fabric.home, stderr);
  assert.equal(backend.kind, "wasm");
  assert.equal(decided.backend, "provider-rule");
  assert.equal(fallback.from, "native-vm");
  assert.equal(fallback.why, unavailable.why);
});

for (const [failure, start, refusal] of [
  ["whose home is in memory", async t => providerIn(t, await temporaryIn(t, "/dev/shm", "fabric-no-disk-")),
    /Native guests keep their files on a local disk\. \/dev\/shm\/fabric-no-disk-\S+work-disks is on tmpfs\. Put FABRIC_HOME on a local disk\./],
  ["without room for its work disk", t => fleet(t, {}, ["--work-disk-mib", "4294967296"]), /work disk needs 4503599627370496 bytes/],
  ["without mkfs.ext4", async t => {
    const shims = await temporary(t, "fabric-no-mkfs-");
    await writeFile(join(shims, "mkfs.ext4"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
    return fleet(t, { PATH: `${shims}:${process.env.PATH}` });
  }, /cannot make\. mkfs\.ext4 -V failed: .*Install util-linux and e2fsprogs/],
]) {
  test(`a provider ${failure} refuses native jobs, pinned or not, and still runs a job that names Wasm`, {
    skip: built || (native.available && process.platform === "linux" ? false : "needs a native VM and /dev/shm"), timeout: 120_000,
  }, async t => {
    const { fabric, pool, capabilities } = await start(t);
    assert.deepEqual(capabilities.backends.map(backend => backend.kind), ["wasm", "native-vm"]);
    assert.deepEqual(capabilities.unavailable, []);
    assert.match(capabilities.nativeAdmissionRefusal, refusal);
    assert.match((await fabric.run(["status"])).stdout, refusal);
    await assert.rejects(fabric.run(["run", "--no-project", "--preset", "fleet", "--deadline", "1s", "--", "uname", "-s"]), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, refusal);
      assert.match(error.stderr, /\nfabric: queued · .+ · fabric explain [0-9a-f]{8}\n$/, "the job ran nowhere");
      return true;
    });
    const where = { kind: "provider", id: capabilities.id };
    const [pinned] = await pool.schedule([guest("native-vm", 512, where, 0)], { deadlineMs: 1000 });
    // The pool reads the advertised refusal and never dispatches the job, so the reason is the pool's, not the provider's.
    assert.equal(pinned.outcome.status, "queued", JSON.stringify(pinned.outcome));
    assert.deepEqual(pinned.refusals, [], JSON.stringify(pinned));
    assert.match(JSON.stringify(pinned.outcome.reason), refusal);

    const [portable] = await pool.schedule([guest("wasm", 256, where, 0)], { deadlineMs: 20_000 });
    assert.deepEqual([portable.outcome.status, portable.outcome.exitCode, portable.outcome.receipt?.backend.kind, portable.outcome.receipt?.fallback],
      ["done", 0, "wasm", undefined], JSON.stringify(portable.outcome));
    const local = await fabric.run(["run", "--preset", "portable", "--", "uname", "-s"]);
    assert.equal(local.stdout, "Linux\n");
  });
}

test("a fleet run writes a native guest's output as it arrives and in full", {
  skip: built || (native.available ? false : native.reason), timeout: 120_000,
}, async t => {
  const { fabric } = await fleet(t);
  // The guest prints the rest only after this test has seen its first line, so a run that held output to the end
  // never finishes. The outcome's captured copy stops at 1,048,576 characters. The command must not depend on it.
  const script = "echo first; read release; head -c 1200000 /dev/zero | tr '\\0' x; echo; echo last";
  const client = spawn(process.execPath, [bin, "run", "--no-project", "--preset", "fleet", "--stdin", "--", "/bin/sh", "-c", script], {
    env: { ...process.env, FABRIC_HOME: fabric.home }, stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  client.stdout.setEncoding("utf8").on("data", text => {
    stdout += text;
    if (stdout.startsWith("first\n") && client.stdin.writable) client.stdin.end("go\n");
  });
  client.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  const code = await new Promise(resolve => client.once("close", resolve));
  assert.equal(code, 0, stderr);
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

  const run = await fabric.run(["run", "--no-project", "--preset", "fleet", "--", "/bin/sh", "-c", "uname -s; cat /sys/devices/system/cpu/online"]);
  assert.equal(run.stdout, "Linux\n0\n");
  const ran = jobReceipt(fabric.home, run.stderr);
  assert.deepEqual(ran.backend, capabilities.backends.find(backend => backend.kind === "native-vm"));
  assert.equal(ran.fallback, undefined);
  assert.equal(ran.placement.cpuList, "0");

  const flagged = await fabric.run(["run", "--no-project", "--preset", "fleet", "--cwd", "/tmp", "--env", "GREETING=hello", "--user", "65534", "--timeout", "1m", "--",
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
  // A job pinned to native-vm never falls back. The pool refuses it before dispatch, so the provider never sees it.
  assert.equal(pinned.outcome.status, "queued");
  assert.deepEqual(pinned.refusals, [], JSON.stringify(pinned));
  assert.match(pinned.outcome.reason[0].why, /native-vm guest needs at least 128 MiB and this job asked for 64 MiB/);

  // A guest above the wasm limit runs in the native VM with the CPUs and RAM it asked for, and is never offered to wasm.
  const big = await fabric.run(["run", "--no-project", "--preset", "fleet", "--cpus", "2", "--memory-mib", "4096", "--",
    "/bin/sh", "-c", "cat /sys/devices/system/cpu/online; awk '/MemTotal/ { print ($2 > 3500000) }' /proc/meminfo"]);
  assert.equal(big.stdout, "0-1\n1\n");
  assert.equal(jobReceipt(fabric.home, big.stderr).backend.kind, "native-vm");
  await writeFile(jobs, JSON.stringify({ command: "true", backend: "wasm", memoryMiB: 4096 }) + "\n");
  const tooBig = await fabric.run(["batch", jobs, "--json", "--deadline", "1s"]).catch(error => error);
  const [refused] = tooBig.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(refused.outcome.status, "queued");
  assert.match(refused.outcome.reason[0].why, /wasm guest, which takes at most 2048 MiB/);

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
  const mountedReceipt = jobReceipt(fabric.home, mounted.stderr);
  assert.equal(mountedReceipt.backend.kind, "native-vm");
  assert.equal(mountedReceipt.fallback, undefined);
  assert.deepEqual(mountedReceipt.transfers.map(transfer => transfer.kind), ["job"]);

  // Cancelling a native job stops its VM and frees the provider's slot.
  const client = spawn(process.execPath, [bin, "run", "--no-project", "--preset", "fleet", "--", "/bin/sh", "-c", "echo started; exec sleep 60"], {
    env: { ...process.env, FABRIC_HOME: fabric.home }, stdio: ["ignore", "pipe", "ignore"],
  });
  const exited = new Promise(resolve => client.once("exit", (code, signal) => resolve(code ?? signal)));
  await new Promise((resolve, reject) => {
    client.stdout.once("data", resolve);
    client.once("exit", () => reject(new Error("The native job ended before it started")));
  });
  const freeSlots = () => pool.registry.refresh().then(() => pool.registry.list()[0].offer.freeSlots);
  assert.equal(await freeSlots(), capabilities.limits.capacitySlots - 1);
  client.kill("SIGINT");
  assert.equal(await exited, 130);
  // The provider frees the slot once its VM has gone. The test's own timeout bounds the wait.
  while (await freeSlots() !== capabilities.limits.capacitySlots) await new Promise(resolve => setTimeout(resolve, 100));
});
