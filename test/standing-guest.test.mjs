import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { openWorkDisks } from "@fabric/guest/work-disk";
import { pausableClock } from "@fabric/guest/pausable-clock";
import { nodeFs } from "@fabric/guest/filesystem";
import { probeNativeJob } from "@fabric/guest/native-job";
import { prepareRoot } from "@fabric/guest/root-image";
import { openFleet } from "../packages/cli/src/fleet.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { publishExport } from "../packages/cli/src/share.ts";
import { openStandingGuest, standingGuests } from "../packages/cli/src/standing-guest.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { buildSpanProof, spanBuildUnavailable } from "../scripts/build-span.mjs";
import { needsFederationBuild } from "./built-checkout.mjs";
import { busyboxRoot, cpioFile } from "./root-tar.mjs";

const probe = await probeNativeJob();
const skip = process.platform !== "linux" ? "needs Linux" : spanBuildUnavailable() || (!probe.available && probe.reason);

async function rootArchive(t, imageDir) {
  const directory = await mkdtemp(join(process.env.FABRIC_HOME, "standing-guest-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initramfs = gunzipSync(await readFile(join(imageDir, "initramfs.cpio.gz")));
  const applets = ["chmod", "echo", "head", "mkdir", "nproc", "seq", "sleep", "tail", "taskset", "test", "wc"]
    .map(applet => ({ path: `bin/${applet}`, type: "symlink", mode: 0o777, target: "busybox" }));
  const probeBinary = join(directory, "job-probe");
  execFileSync("cc", ["-static", "-O2", "-pthread", "-o", probeBinary, fileURLToPath(new URL("fixtures/job-probe.c", import.meta.url))]);
  applets.push({ path: "bin/job-probe", mode: 0o755, data: await readFile(probeBinary) });
  await writeFile(join(directory, "root.tar"), busyboxRoot(cpioFile(initramfs, "bin/busybox"), applets));
  return directory;
}

async function prepare(t) {
  const directory = await rootArchive(t, probe.imageDir);
  buildSpanProof(directory, process.arch === "x64" ? "amd64" : "arm64");
  const root = await prepareRoot(join(directory, "root.tar"), { cacheDir: join(directory, "roots") });
  t.after(() => root[Symbol.asyncDispose]());
  const agent = await readFile(join(directory, "span-proof"));
  const open = async () => {
    const stop = new AbortController();
    const guest = await openStandingGuest({ provider: { id: "a".repeat(64), name: "host" }, agent, root, cpus: 2, memoryMiB: 1024,
      startupMs: 30_000, signal: stop.signal, diagnostic: bytes => t.diagnostic(bytes.toString().trim()) });
    t.after(async () => { stop.abort(); await guest.ended(); });
    return { stop, guest };
  };
  return { directory, agent, root, open };
}
const job = (id, script, options = {}) => ({ id, command: ["sh", "-c", script], user: "dev", memoryMiB: 256, ...options });

test("a provider's guest runs many jobs, apart from each other and within their limits", { skip, timeout: 300_000 }, async t => {
  const { directory, open } = await prepare(t);
  const { guest } = await open();

  const plain = await guest.run(job("plain", 'echo "$WORD from $(id -un)"; echo problem >&2; cat; exit 7', { env: { WORD: "hello" }, stdin: "input\n" }));
  assert.deepEqual([plain.stdout, plain.stderr, plain.exitCode], ["hello from dev\ninput\n", "problem\n", 7]);

  // Each waits for the other, so both run at the same time, and neither sees what the other wrote.
  const steps = join(directory, "steps");
  await mkdir(steps, { mode: 0o777 });
  const together = name => job(name, `echo ${name} > /tmp/mine; sleep 1; cat /tmp/mine; ls /tmp | wc -l; ls /proc | grep -c '^[0-9]'`);
  const started = performance.now();
  const both = await Promise.all([guest.run(together("one")), guest.run(together("two"))]);
  t.diagnostic(`two jobs of one second took ${Math.round(performance.now() - started)} ms`);
  assert.deepEqual(both.map(({ stdout }) => stdout.split("\n").slice(0, 2)), [["one", "1"], ["two", "1"]]);

  await writeFile(join(steps, "given"), "from the host\n");
  const folders = [{ fs: nodeFs(steps), at: "/given", readOnly: true }];
  const seen = await guest.run(job("folder", "cat /given/given; echo changed > /given/given", { folders }));
  assert.match(seen.stdout, /^from the host\n$/);
  assert.notEqual(seen.exitCode, 0);
  assert.equal(await readFile(join(steps, "given"), "utf8"), "from the host\n");
  assert.equal((await guest.run(job("later", "ls /given"))).exitCode === 0, false);

  // A job past its memory limit ends alone.
  const neighbour = guest.run(job("neighbour", "sleep 3; echo still here"));
  const greedy = await guest.run(job("greedy", "tail /dev/zero", { memoryMiB: 64 }));
  // The launcher goes with it, so nothing is left to report an exit status.
  assert.deepEqual([greedy.exitCode, greedy.signal], [null, 9]);
  assert.equal((await neighbour).stdout, "still here\n");

  const cancel = new AbortController();
  const cancelled = guest.run(job("cancelled", "echo up; sleep 1000 & sleep 1000", { signal: cancel.signal, onStdout: () => cancel.abort(new Error("enough")) }));
  await assert.rejects(cancelled, /enough/);
  assert.equal((await guest.run(job("after", "echo fine"))).stdout, "fine\n");
  await guest.close();
});

test("a guest that dies fails its jobs, and another one opens", { skip, timeout: 300_000 }, async t => {
  const { open } = await prepare(t);
  const first = await open();
  const up = Promise.withResolvers();
  const lost = first.guest.run(job("lost", "echo up; sleep 1000", { onStdout: up.resolve }));
  await up.promise;
  first.stop.abort(new Error("the machine went away"));
  await assert.rejects(lost);
  await first.guest.ended();
  await assert.rejects(first.guest.run(job("late", "true")));
  const second = await open();
  assert.equal((await second.guest.run(job("again", "echo back"))).stdout, "back\n");
});

/** Signals every VM whose files are below `directory`. */
async function killGuests(directory, signal) {
  let found = 0;
  for (const pid of (await readdir("/proc")).filter(name => /^\d+$/.test(name))) {
    const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (!/qemu-system/.test(command.split("\0")[0]) || !command.includes(directory)) continue;
    process.kill(Number(pid), signal);
    found++;
  }
  assert.ok(found, "No VM runs for this provider");
}

const native = await checkNative();
test("jobs sent to a provider run in the one guest it opened", {
  skip: unixSocketUnavailable || needsFederationBuild || (native.available ? false : native.reason), timeout: 300_000,
}, async t => {
  const directory = await rootArchive(t, native.imageDir);
  await using cluster = await startLoopbackFleet(t.signal);
  await using fleet = await openFleet({ home: cluster.home, signal: t.signal, roots: true });
  await fleet.attach({ archive: join(directory, "root.tar") });
  const send = async (script, options = {}, io = {}) => {
    const { outcome } = await fleet.schedule({ command: ["sh", "-c", script], size: { cpus: 1, memoryMiB: 256 }, user: "dev", standing: "example", ...options },
      { signal: t.signal, ...io });
    return outcome;
  };
  const boot = "cat /proc/sys/kernel/random/boot_id; id -un";
  const first = await send(boot);
  assert.equal(first.status, "done", JSON.stringify(first));
  const second = await send(boot);
  t.diagnostic(`waited ${Math.round(first.receipt.timings.bootMs)} ms for the guest, then ${Math.round(second.receipt.timings.bootMs)} ms; ` +
    `the second job took ${Math.round(second.receipt.timings.execMs)} ms`);
  assert.match(first.stdout, /^[0-9a-f-]{36}\ndev\n$/);
  assert.equal(second.stdout, first.stdout);

  const failed = await send('echo "$WORD" >&2; exit 3', { env: { WORD: "why" } });
  assert.deepEqual([failed.status, failed.exitCode, failed.stderr], ["done", 3, "why\n"]);
  const fed = await send("cat", {}, { onStdin: writer => { void writer.write(Buffer.from("from the submitter\n")).then(() => writer.end()); } });
  assert.equal(fed.stdout, "from the submitter\n");

  const cancel = new AbortController();
  const waiting = send("echo up; sleep 1000", {}, { signal: cancel.signal, onEvent: event => { if (event.type === "output") cancel.abort(new Error("enough")); } });
  await assert.rejects(waiting, /enough/);
  assert.equal((await send(boot)).stdout, first.stdout);

  const late = await send("sleep 1000", { timeoutMs: 1000 });
  assert.deepEqual([late.status, late.signal], ["killed", "TimeoutError"]);

  const shared = join(directory, "shared");
  await mkdir(shared);
  await writeFile(join(shared, "file"), "an export\n");
  const { response } = await publishExport(cluster.home, { name: "shared", directory: shared, mode: "ro", allow: [first.receipt.provider.id], ttlMs: 60_000 }, undefined, t.signal);
  const read = await send("cat /shared/file; echo x > /shared/file", { mounts: [{ export: "shared", at: "/shared", mode: "ro" }] });
  response.destroy();
  assert.equal(read.stdout, "an export\n");
  assert.notEqual(read.exitCode, 0);

  // Kill the guest under a job. That job is lost and not sent again, and the next one gets another guest.
  const lost = await send("echo up; sleep 1000", {}, { onEvent: async event => { if (event.type === "output") await killGuests(cluster.directory, "SIGKILL"); } });
  assert.equal(lost.status, "lost", JSON.stringify(lost));
  const after = await send(boot);
  t.diagnostic(`the job after a killed guest waited ${Math.round(after.receipt.timings.bootMs)} ms`);
  assert.match(after.stdout, /^[0-9a-f-]{36}\ndev\n$/);
  assert.notEqual(after.stdout, first.stdout);

  // Another project's jobs never run in this project's guest.
  assert.notEqual((await send(boot, { standing: "another" })).stdout, after.stdout);

  // A job sent right after its guest died gets another guest.
  for (let round = 0; round < 6; round++) {
    await killGuests(cluster.directory, "SIGKILL");
    const next = await send(boot);
    assert.equal(next.status, "done", `round ${round}: ${JSON.stringify(next)}`);
  }

  // A submitter that dies takes its own job with it, and neither the provider nor the job beside it.
  const up = Promise.withResolvers();
  const beside = send("echo up; sleep 4; echo finished", {}, { onEvent: event => { if (event.type === "output") up.resolve(); } });
  await up.promise;
  const leaving = spawn(process.execPath, [fileURLToPath(new URL("fixtures/standing-submitter.mjs", import.meta.url)), cluster.home, join(directory, "root.tar")],
    { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => leaving.kill("SIGKILL"));
  await once(leaving.stdout, "data");
  leaving.kill("SIGKILL");
  const survived = await beside;
  assert.deepEqual([survived.status, survived.stdout], ["done", "up\nfinished\n"], JSON.stringify(survived));

  // A guest that stops answering is given up: its job ends at its limit and the next one gets another guest.
  const before = (await send(boot)).stdout;
  const running = Promise.withResolvers();
  const hung = send("echo up; sleep 1000", { timeoutMs: 3000 }, { onEvent: event => { if (event.type === "output") running.resolve(); } });
  await running.promise;
  await killGuests(cluster.directory, "SIGSTOP");
  const stopped = await hung;
  assert.deepEqual([stopped.status, stopped.signal], ["killed", "TimeoutError"], JSON.stringify(stopped));
  const fresh = await send(boot);
  assert.equal(fresh.status, "done", JSON.stringify(fresh));
  assert.notEqual(fresh.stdout, before);
});

test("one job cannot fill the disk, in bytes or in files", {
  skip: unixSocketUnavailable || needsFederationBuild || (native.available ? false : native.reason), timeout: 300_000,
}, async t => {
  const size = process.env.FABRIC_WORK_DISK_MIB;
  process.env.FABRIC_WORK_DISK_MIB = "4096";
  t.after(() => { process.env.FABRIC_WORK_DISK_MIB = size; });
  const directory = await rootArchive(t, native.imageDir);
  await using cluster = await startLoopbackFleet(t.signal);
  await using fleet = await openFleet({ home: cluster.home, signal: t.signal, roots: true });
  await fleet.attach({ archive: join(directory, "root.tar") });
  const send = async (script, io = {}) => {
    const { outcome } = await fleet.schedule({ command: ["sh", "-c", script], size: { cpus: 1, memoryMiB: 1024 }, user: "dev", standing: "example" },
      { signal: t.signal, ...io });
    assert.equal(outcome.status, "done", JSON.stringify(outcome));
    return outcome.stdout;
  };
  // A job that fills its share leaves the job beside it room, on the disks and in the overlay alike.
  const beside = send("sleep 3; head -c 100000000 /dev/zero > /tmp/mine && echo wrote");
  assert.equal(await send("head -c 3000000000 /dev/zero > /tmp/all 2>/dev/null || echo full; head -c 3000000000 /dev/zero > /home/dev/all 2>/dev/null || echo full"), "full\nfull\n");
  assert.equal(await beside, "wrote\n");
  const full = Promise.withResolvers();
  const files = send("i=0; while echo -n > /home/dev/$i; do i=$((i+1)); done 2>/dev/null; echo full; sleep 5",
    { onEvent: event => { if (event.type === "output") full.resolve(); } });
  await full.promise;
  assert.equal(await send("echo mine > /tmp/one && cat /tmp/one"), "mine\n");
  assert.equal(await files, "full\n");
});

/** The VMs whose files are below `directory`, without waiting, so that nothing else runs meanwhile. */
function guestsNow(directory) {
  return readdirSync("/proc").filter(name => /^\d+$/.test(name)).filter(pid => {
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      return /qemu-system/.test(command.split("\0")[0]) && command.includes(directory);
    } catch { return false; }
  }).map(Number);
}

test("a provider keeps guests apart and replaces one that died or froze", { skip, timeout: 300_000 }, async t => {
  const { directory, agent, root } = await prepare(t);
  const disks = await openWorkDisks(join(directory, "work"));
  const guests = standingGuests({ provider: { id: "a".repeat(64), name: "host" }, agent: async () => agent, cpus: 2, memoryMiB: 1024, memoryBudgetMiB: 8192,
    root: () => ({ image: root.image, receipt: { sha256: root.sha256, cache: "hit" }, async [Symbol.asyncDispose]() {} }),
    workDisk: signal => disks.allocate(256, signal),
    backend: { kind: "native-vm", cost: "native", hypervisor: probe.hypervisor, nativeLinuxImage: probe.imageDigest },
    log: line => t.diagnostic(line) });
  t.after(() => guests.close());
  const send = (script, { submitter = "one", signal = t.signal, output } = {}) => guests.run(
    { command: "sh", args: ["-c", script], cpus: 1, memoryMiB: 256, user: "dev", root: { image: root.image, sha256: root.sha256 },
      standing: { project: "example", submitter } },
    { id: randomUUID(), signal, onEvent: event => { if (event.type === "output") output?.(); } }, []);
  const boot = async options => (await send("cat /proc/sys/kernel/random/boot_id", options)).stdout;
  const stop = signal => {
    const found = guestsNow(directory);
    assert.ok(found.length, "No VM runs");
    for (const pid of found) process.kill(pid, signal);
  };

  // Two submitters that use one project name never share a guest.
  const first = await boot();
  assert.notEqual(await boot({ submitter: "two" }), first);
  assert.equal(await boot(), first);

  // A job sent after its guest died, before this process can have heard of it, gets another guest.
  stop("SIGKILL");
  // A dead process has no command line. Nothing else runs here meanwhile, so the exit is not yet handled.
  while (guestsNow(directory).length);
  const second = await boot();
  assert.notEqual(second, first);

  // A guest that freezes while it opens is replaced, and the job that waited for it runs.
  stop("SIGKILL");
  const waiting = boot({ submitter: "three" });
  while (!guestsNow(directory).length) await new Promise(resolve => setImmediate(resolve));
  stop("SIGSTOP");
  assert.match(await waiting, /^[0-9a-f-]{36}\n$/);

  // A frozen guest is noticed without any deadline.
  const up = Promise.withResolvers();
  const hung = send("echo up; sleep 1000", { submitter: "three", output: up.resolve });
  await up.promise;
  stop("SIGSTOP");
  await assert.rejects(hung);
  assert.match(await boot({ submitter: "three" }), /^[0-9a-f-]{36}\n$/);
});

test("a job's deadline stands still while the host has its standing guest paused", { skip, timeout: 120_000 }, async t => {
  const { directory, agent, root } = await prepare(t);
  let short = false;
  const disks = await openWorkDisks(join(directory, "work"), { freeBytes: () => short ? 4096 : 100 * 2 ** 30 });
  const guests = standingGuests({ provider: { id: "a".repeat(64), name: "host" }, agent: async () => agent, cpus: 2, memoryMiB: 1024, memoryBudgetMiB: 8192,
    root: () => ({ image: root.image, receipt: { sha256: root.sha256, cache: "hit" }, async [Symbol.asyncDispose]() {} }),
    // Only a growing disk makes a host pause its guest.
    workDisk: signal => disks.allocate(256, signal, { grows: true }),
    backend: { kind: "native-vm", cost: "native", hypervisor: probe.hypervisor, nativeLinuxImage: probe.imageDigest },
    log: line => t.diagnostic(line) });
  t.after(() => guests.close());
  // Runs one job against a deadline that pauses on its events, as a provider's does.
  const send = async (script, heard) => {
    const clock = pausableClock();
    const late = new AbortController();
    const clear = clock.timeout(() => late.abort(new Error("past the deadline")), 10_000);
    const events = [];
    try {
      const result = await guests.run(
        { command: "sh", args: ["-c", script], cpus: 1, memoryMiB: 256, user: "dev", root: { image: root.image, sha256: root.sha256 },
          standing: { project: "example", submitter: "one" } },
        { id: randomUUID(), signal: late.signal, onEvent: event => {
          if (event.type === "paused") clock.pause();
          if (event.type === "resumed") clock.resume();
          if (event.type === "paused" || event.type === "resumed") events.push(event.type);
          heard?.(event);
        } }, []);
      return { ...result, events };
    } finally { clear(); }
  };
  assert.equal((await send("echo ready")).stdout, "ready\n");

  let joined, lifted;
  const first = send("echo up; sleep 4; echo finished", event => {
    if (event.type === "output" && !lifted) {
      short = true;
      // Longer than the deadline, and lifted whether or not any job hears of the pause.
      lifted = setTimeout(() => { short = false; }, 14_000);
    }
    if (event.type !== "paused" || joined) return;
    // A job sent to a guest that is already paused is told so too.
    joined = new Promise(setImmediate).then(() => send("echo joined"));
  });
  const result = await first;
  assert.deepEqual([result.exitCode, result.stdout, result.events], [0, "up\nfinished\n", ["paused", "resumed"]]);
  const second = await joined;
  assert.deepEqual([second.exitCode, second.stdout, second.events], [0, "joined\n", ["paused", "resumed"]]);
});

/** A provider's guests, reached as its jobs reach them. */
async function keeper(t, options = {}) {
  const { directory, agent, root } = await prepare(t);
  const disks = await openWorkDisks(join(directory, "work"));
  const guests = standingGuests({ provider: { id: "a".repeat(64), name: "host" }, agent: async () => agent, cpus: 2, memoryMiB: 2048,
    root: () => ({ image: root.image, receipt: { sha256: root.sha256, cache: "hit" }, async [Symbol.asyncDispose]() {} }),
    workDisk: signal => disks.allocate(512, signal), memoryBudgetMiB: 8192,
    backend: { kind: "native-vm", cost: "native", hypervisor: probe.hypervisor, nativeLinuxImage: probe.imageDigest },
    log: line => t.diagnostic(line), ...options });
  t.after(() => guests.close());
  const send = (script, { project = "example", memoryMiB = 256, folders = [], output, network, sha256 = root.sha256, argv = ["sh", "-c", script], signal = t.signal } = {}) => guests.run(
    { command: argv[0], args: argv.slice(1), cpus: 1, memoryMiB, user: "dev", root: { image: root.image, sha256 }, ...(network && { network }),
      standing: { project, submitter: "one" } },
    { id: randomUUID(), signal, onEvent: event => { if (event.type === "output") output?.(event); } }, folders);
  return { directory, root, send };
}
const bootId = "cat /proc/sys/kernel/random/boot_id";

test("jobs at their process limits leave their guest room to run", { skip, timeout: 200_000 }, async t => {
  const { send } = await keeper(t);
  const first = (await send(`${bootId}; cat /proc/sys/kernel/threads-max`)).stdout.split("\n");
  let up = 0;
  const full = Promise.withResolvers();
  const hogs = [1, 2].map(() => send("job-probe threads 8150 12", { memoryMiB: 900, output: () => { if (++up === 2) full.resolve(); } }));
  await full.promise;
  // These may not start while the others hold every thread they may have, which must not cost the guest.
  for (let i = 0; i < 3; i++) await send("true").catch(error => t.diagnostic(error.message));
  const started = (await Promise.all(hogs)).map(result => Number(/^(\d+) threads\n$/.exec(result.stdout)[1]));
  t.diagnostic(`${started.join(" + ")} threads of ${first[1]}`);
  // The guest's agent dies when it cannot start a thread, so every job together stays below what the kernel allows.
  assert.ok(started[0] + started[1] <= Number(first[1]) - 1024, `${started[0]} + ${started[1]} threads of ${first[1]}`);
  assert.equal((await send(bootId)).stdout, `${first[0]}\n`);
});

test("a guest whose jobs used up its processes is still noticed when it freezes", { skip, timeout: 200_000 }, async t => {
  const { directory, send } = await keeper(t, { memoryMiB: 8192 });
  const first = (await send(bootId)).stdout;
  // A job that cannot start its own last process is beside the point.
  await Promise.all(Array.from({ length: 5 }, () => send("job-probe threads 8150 20", { memoryMiB: 1400 }).catch(error => t.diagnostic(error.message))));
  const [pid] = guestsNow(directory);
  process.kill(pid, "SIGSTOP");
  while (guestsNow(directory).includes(pid)) await new Promise(resolve => setTimeout(resolve, 200));
  assert.notEqual((await send(bootId)).stdout, first);
});

test("a large guest and its small jobs outlast jobs at their process limits, and no launcher's failure is a job's status", { skip, timeout: 600_000 }, async t => {
  const { send } = await keeper(t, { memoryMiB: 8192 });
  const first = (await send(`${bootId}; cat /proc/sys/kernel/threads-max`)).stdout.split("\n");
  // The guest's first PID namespace has 32,768 numbers when it has up to 32 vCPUs, and every thread takes one. A job
  // sees its own namespace's larger limit.
  const numbers = Math.min(Number(first[1]), 32_768);
  // The agent died now and then under this load, so it runs more than once.
  for (let round = 0; round < 3; round++) {
    let up = 0;
    const full = Promise.withResolvers();
    const hogs = Array.from({ length: 5 }, () => send("job-probe threads 8150 25", { memoryMiB: 1400, output: () => { if (++up === 5) full.resolve(); } })
      .catch(error => { t.diagnostic(error.message); return undefined; }));
    await Promise.race([full.promise, Promise.all(hogs)]);
    for (let i = 0; i < 6; i++) {
      // The command ran and said so, or the job is refused or lost: never done without its output.
      const outcome = await send("echo ran").then(result => `${result.exitCode} ${result.stdout.trim()}`, error => { t.diagnostic(error.message); });
      if (outcome !== undefined) assert.equal(outcome, "0 ran");
    }
    const started = (await Promise.all(hogs)).map(result => Number(/^(\d+) threads\n$/.exec(result?.stdout ?? "")?.[1] ?? 0));
    const all = started.reduce((sum, count) => sum + count, 0);
    t.diagnostic(`round ${round}: ${started.join(" + ")} = ${all} threads, ${numbers} numbers`);
    assert.ok(all <= numbers - 1024, `${all} threads of ${numbers} numbers`);
    assert.equal((await send(bootId)).stdout, `${first[0]}\n`);
  }
});

test("a job cannot lift its core limit or its disk limit, and one that never ran is not an exit status", { skip, timeout: 200_000 }, async t => {
  const { send } = await keeper(t);
  // Two busy loops for three seconds get one core's time, not two, although the job widened the cores it may run on.
  const cores = await send("taskset -p ffffffff $$ >/dev/null; nproc; while :; do :; done & a=$!; while :; do :; done & b=$!; " +
    "sleep 3; kill $a $b; wait; times");
  const [counted, , children] = cores.stdout.split("\n");
  assert.equal(counted, "2");
  const seconds = children.split(" ").map(time => time.split(/[ms]/)).reduce((sum, [minutes, rest]) => sum + Number(minutes) * 60 + Number(rest), 0);
  assert.ok(seconds > 0 && seconds < 4.5, `a job of one core used ${seconds} s of processor time in 3 s`);
  assert.equal((await send("job-probe flags /tmp/file")).stdout, "Operation not permitted\n");
  // What the launcher says before its command starts is not the command's.
  await assert.rejects(send("true", { memoryMiB: 1 }), /did not run/);
  assert.equal((await send("echo own >&2; exit 125")).stderr, "own\n");
  // A job past its memory limit is ended by the kernel with its launcher, and that is its outcome.
  const hungry = await send("echo up >&2; tail /dev/zero", { memoryMiB: 64 });
  assert.deepEqual([hungry.exitCode, hungry.signal, hungry.stderr], [null, "SIGKILL", "up\n"]);
  // A name that no directory of PATH holds is the command's own failure, as from a shell.
  const missing = await send("", { argv: ["fabric-no-such-command"] });
  assert.equal(missing.exitCode, 127, JSON.stringify(missing));
  // A short line of standard error arrives while the job still runs.
  const cancel = new AbortController();
  const heard = Promise.withResolvers();
  const quiet = send("echo waiting >&2; sleep 60; echo done >&2", { signal: cancel.signal, output: event => heard.resolve(Buffer.from(event.data).toString()) })
    .catch(() => undefined);
  assert.equal(await Promise.race([heard.promise, quiet.then(() => "the job ended first")]), "waiting\n");
  cancel.abort(new Error("heard it"));
  await quiet;
  // The launcher's marks are nowhere a job can read them, so it cannot claim a status that is not its own.
  const seen = await send("tr '\\0' ' ' </proc/1/cmdline >&2; echo");
  assert.equal(seen.exitCode, 0);
  assert.doesNotMatch(seen.stderr, /started/);
});

test("jobs within their limits fill the budget without the guest running out, and a guest that does is no job's own end", { skip, timeout: 300_000 }, async t => {
  const { send } = await keeper(t);
  // The guest has room beyond the budget for its kernel and agent, so two jobs near their limits both finish.
  for (let round = 0; round < 3; round++) {
    const results = await Promise.all([1, 2].map(() => send("job-probe hold 1000 3", { memoryMiB: 1024 })));
    assert.deepEqual(results.map(({ exitCode, signal, stdout }) => [exitCode, signal, stdout]), [[0, null, "held 1000\n"], [0, null, "held 1000\n"]]);
  }
  // Limits that together pass the guest's memory: the kernel ends a job that is within its own, and that job is lost.
  const outcomes = await Promise.all([1, 2].map(() => send("job-probe hold 1400 5", { memoryMiB: 2000 })
    .then(({ exitCode, signal }) => `${exitCode} ${signal}`, error => error.message)));
  t.diagnostic(outcomes.join("; "));
  assert.ok(outcomes.some(outcome => /the guest ran out of memory/.test(outcome)), outcomes.join("; "));
  for (const outcome of outcomes) assert.match(outcome, /^0 null$|the guest ran out of memory/);
});

test("idle guests stay few and inside the memory budget, and an idle one is closed in time", { skip, timeout: 300_000 }, async t => {
  const { directory, send } = await keeper(t);
  for (const project of ["a", "b", "c", "d", "e"]) await send("true", { project });
  while (guestsNow(directory).length > 4) await new Promise(resolve => setTimeout(resolve, 200));
  const small = await keeper(t, { memoryBudgetMiB: 1 });
  await small.send("true");
  while (guestsNow(small.directory).length) await new Promise(resolve => setTimeout(resolve, 200));
  const brief = await keeper(t, { idleMs: 1000 });
  await brief.send("true");
  while (guestsNow(brief.directory).length) await new Promise(resolve => setTimeout(resolve, 200));
});

test("another root or network is another guest, and a read-only folder stays one", { skip, timeout: 200_000 }, async t => {
  const { directory, root, send } = await keeper(t);
  const folder = join(directory, "folder");
  await mkdir(folder);
  const first = (await send(bootId)).stdout;
  assert.notEqual((await send(bootId, { sha256: "f".repeat(64) })).stdout, first);
  assert.notEqual((await send(bootId, { network: "direct" })).stdout, first);
  const written = await send("echo no > /data/file || echo refused", { folders: [{ fs: nodeFs(folder), at: "/data", readOnly: true }] });
  assert.equal(written.stdout, "refused\n");
  assert.deepEqual(await readdir(folder), []);
});
