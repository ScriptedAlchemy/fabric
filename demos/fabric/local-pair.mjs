// The one way to run a measurement on a two-member guest: one guest over two
// endpoints, the second a child process running the same script. By default
// both are on this machine (unix transport). With PAIR_REMOTE and
// PAIR_REMOTE_STAGE the second runs on another machine over two plain TCP
// streams on a trusted LAN: PAIR_REMOTE is the command that runs a shell line
// there (an SSH wrapper), PAIR_REMOTE_STAGE a copy of this checkout with
// bin/node, and PAIR_REMOTE_ADDRESS the address this machine reaches it on.
// PAIR_RDMA='{"device":"rocep1s0f1","port":1,"gidIndex":5,"address":"10.203.0.1"}'
// replaces the TCP streams with the pager's direct RDMA path; the queue
// coordinates travel over the remote command's standard streams. A harness calls withPair() and gets the guest, a
// shell, CPU masks and measure(); it never boots, spawns or cleans up itself.
//
// measure() is the only timed step, and it refuses work it cannot check: the
// command must print the sha256 of what it produced, and every phase that
// names the same `work` must print the same digest. A phase that lost jobs
// therefore fails instead of looking fast. report() carries the kernel image's
// hash and boot arguments, so a result always says what it ran on.
//
// PAIR_LIVE=<file> makes any run watchable: every PAIR_LIVE_SECONDS (default 5)
// while the guest is up, one JSON line is appended to the file on the machine
// running the primary, saying what both members did since the last line and
// which units they fetched most (see watch-pair.mjs). measure() cuts a line at
// each phase's start and end, so every line belongs to one phase. The samples
// run guest commands beside the measured one; report() says when they did.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";
import { addKinds, holds, kindShares, lookInside, memberJiffies, pagerMeter, share } from "./pair-sample.mjs";

export { unitBytes } from "./pair-sample.mjs";
const log = message => process.stderr.write(`${message}\n`);

async function machineFor(entry, name) {
  const federation = createInstance({ name, plugins: [nodeRemotes()], remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
  return federation.loadRemote("unkernel_remote/machine");
}

/**
 * A measured phase counts only if its command proved what it produced: its
 * last line is a sha256, equal to every earlier phase of the same work.
 */
export function checkWork(digests, name, work, digest) {
  // The sha256 of no bytes at all: the command hashed an empty result.
  if (digest === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855") throw new Error(`${name}: the command hashed empty output, so it produced nothing to check`);
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`${name}: a measured command must end by printing the sha256 of its output (use: ... | sha256sum | cut -d" " -f1), got "${digest}"`);
  if (digests.has(work) && digests.get(work) !== digest) throw new Error(`${name}: output differs from an earlier phase of the same work "${work}"`);
  digests.set(work, digest);
}

/** The hex CPU mask of CPUs first..first+count-1, for any number of CPUs. */
export const cpuMask = (first, count) => (((1n << BigInt(count)) - 1n) << BigInt(first)).toString(16);

/**
 * Boot the pair and run body({ vm, sh, measure, report, cpus, perMember, masks }).
 * `self` is the calling script's import.meta.url; `disk` one image or an ordered array of images (paths or { path, readOnly }). Returns what body returns.
 * KERNEL_ARGS adds kernel arguments; PLACEMENT picks the policy (default "numa");
 * CPUS_PER_MEMBER sets the size (default 8), PAIR_MEMORY_MIB the guest RAM
 * (default 1536), PAIR_TIMEOUT_S the limit on one guest command (default 600);
 * GUEST_JIT=0 turns the JIT off. PAIR_LIVE and PAIR_LIVE_SECONDS: see the top of this file.
 * body also gets `meter`, the pair's pagerMeter, and `sample(window, { top })`,
 * which takes a window and names its hottest units in one guest shell.
 */
export async function withPair({ self, kernelPath, manifest = "dist/node/mf-manifest.json", memoryMiB = Number(process.env.PAIR_MEMORY_MIB ?? 1536), disk }, body) {
  const leaf = process.env.FABRIC_PAIR_LEAF && JSON.parse(process.env.FABRIC_PAIR_LEAF);
  // PAIR_POLICY adds pager policy fields as JSON, for example {"holdUs":200}.
  const policy = { placement: process.env.PLACEMENT ?? "numa", ...JSON.parse(process.env.PAIR_POLICY ?? "{}") };
  if (leaf) {
    const machine = await machineFor(leaf.entry, "pair_leaf");
    let transport = { kind: "unix", directory: leaf.directory };
    if (leaf.rdma) {
      // Coordinates leave as PAIR_RDMA lines and arrive as JSON lines on stdin.
      const arrived = new Map(), waiting = new Map();
      createInterface({ input: process.stdin }).on("line", line => {
        const { channel, coordinates } = JSON.parse(line);
        if (waiting.has(channel)) { waiting.get(channel)(coordinates); waiting.delete(channel); } else arrived.set(channel, coordinates);
      });
      const directory = await mkdtemp(join(tmpdir(), "uk-pair-"));
      transport = { kind: "rdma", paging: "direct", directory, ...leaf.rdma, exchange(channel, coordinates) {
        console.log("PAIR_RDMA " + JSON.stringify({ channel, coordinates }));
        return arrived.has(channel) ? arrived.get(channel) : new Promise(resolve => waiting.set(channel, resolve));
      } };
    } else if (leaf.listen) {
      // Two listeners; the primary learns the ports from one line of output and connects to each once.
      const servers = await Promise.all(["control", "paging"].map(async () => {
        const server = createServer({ noDelay: true }).listen(0, leaf.listen);
        await once(server, "listening");
        return server;
      }));
      console.log("PAIR_READY " + JSON.stringify(servers.map(server => server.address().port)));
      const [control, paging] = await Promise.all(servers.map(async server => (await once(server, "connection"))[0]));
      servers.forEach(server => server.close());
      transport = { kind: "sockets", control, paging };
    }
    await machine.join({ kernel: new Uint8Array(await readFile(leaf.kernel)),
      fabric: { transport, maxMemoryMiB: leaf.memoryMiB, policy, log } });
    process.exit(0);
  }
  if (!kernelPath) throw new TypeError("withPair needs a kernel image path");
  const entry = URL.canParse(manifest) ? manifest : pathToFileURL(resolve(manifest)).href;
  const kernel = new Uint8Array(await readFile(kernelPath));
  const perMember = Number(process.env.CPUS_PER_MEMBER ?? 8), cpus = 2 * perMember;
  const kernelArgs = (process.env.KERNEL_ARGS ?? "").split(" ").filter(Boolean);
  const work = await mkdtemp(join(tmpdir(), "uk-pair-"));
  const directory = join(work, "leaf");
  await mkdir(directory, { mode: 0o700 });
  const remote = process.env.PAIR_REMOTE, stage = process.env.PAIR_REMOTE_STAGE, address = process.env.PAIR_REMOTE_ADDRESS;
  let child, transport = { kind: "unix", directory };
  if (remote) {
    if (!stage || !address) throw new TypeError("PAIR_REMOTE needs PAIR_REMOTE_STAGE and PAIR_REMOTE_ADDRESS");
    // The same script, kernel and manifest at the same relative paths in the remote stage.
    const here = resolve("."), relative = path => resolve(path).slice(here.length + 1);
    const rdma = process.env.PAIR_RDMA && JSON.parse(process.env.PAIR_RDMA);
    const { address: rdmaAddress, ...verbs } = rdma ?? {};
    const leafSpec = { entry: pathToFileURL(join(stage, relative(fileURLToPath(new URL(entry))))).href, kernel: join(stage, relative(kernelPath)), memoryMiB,
      ...(rdma ? { rdma: { ...verbs, peerAddress: rdmaAddress } } : { listen: address }) };
    const quote = value => `'${String(value).replace(/'/g, "'\\''")}'`;
    const env = ["PLACEMENT", "GUEST_JIT", "PAIR_POLICY"].filter(key => process.env[key] !== undefined).map(key => `${key}=${quote(process.env[key])}`).join(" ");
    child = spawn("sh", ["-c", `${remote} ${quote(`cd ${quote(stage)} && ${env} FABRIC_PAIR_LEAF=${quote(JSON.stringify(leafSpec))} bin/node ${quote(relative(fileURLToPath(self)))}`)}`],
      { stdio: [rdma ? "pipe" : "ignore", "pipe", "inherit"] });
    const lines = createInterface({ input: child.stdout });
    if (rdma) {
      const arrived = new Map(), waiting = new Map();
      lines.on("line", line => {
        if (!line.startsWith("PAIR_RDMA ")) return log(line);
        const { channel, coordinates } = JSON.parse(line.slice(10));
        if (waiting.has(channel)) { waiting.get(channel)(coordinates); waiting.delete(channel); } else arrived.set(channel, coordinates);
      });
      transport = { kind: "rdma", paging: "direct", directory, ...verbs, peerAddress: address, exchange(channel, coordinates) {
        child.stdin.write(JSON.stringify({ channel, coordinates }) + "\n");
        return arrived.has(channel) ? arrived.get(channel) : new Promise(resolve => waiting.set(channel, resolve));
      } };
    } else {
      const ports = await new Promise((ready, failed) => {
        lines.on("line", line => line.startsWith("PAIR_READY ") ? ready(JSON.parse(line.slice(11))) : log(line));
        child.once("exit", code => failed(new Error(`the remote endpoint exited with ${code} before it was ready`)));
      });
      const [control, paging] = await Promise.all(ports.map(async port => {
        const socket = connect({ host: address, port, noDelay: true });
        await once(socket, "connect");
        return socket;
      }));
      transport = { kind: "sockets", control, paging };
    }
  } else {
    child = spawn(process.execPath, [fileURLToPath(self)], { stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, FABRIC_PAIR_LEAF: JSON.stringify({ entry, kernel: resolve(kernelPath), directory, memoryMiB }) } });
  }
  const disks = [];
  try {
    const machine = await machineFor(entry, "pair_primary");
    // Images attach to the primary as /dev/wda, /dev/wdb and so on.
    if (disk) {
      const { ClusterFileDisk } = await import("../../federation/cluster-disk.mjs");
      for (const spec of Array.isArray(disk) ? disk : [disk]) {
        const { path, readOnly } = typeof spec === "string" ? { path: spec } : spec;
        disks.push(new ClusterFileDisk(path, { readOnly }));
      }
    }
    const vm = await machine.boot({ kernel, cpus, memoryMiB, fabric: { transport, primaryCpus: perMember, ...(disks.length && { disks }),
      policy, bootArgs: kernelArgs, jit: process.env.GUEST_JIT !== "0", bootTimeoutMs: 600_000, log } });
    const booted = performance.now();
    try {
      const sh = async (command, input) => {
        const result = await vm.exec("sh", ["-ec", command], { timeout: Number(process.env.PAIR_TIMEOUT_S ?? 600) * 1000, input });
        assert.equal(result.exitCode, 0, result.stderr);
        return result.stdout.trim();
      };
      assert.equal(await sh("cat /sys/devices/system/node/node0/cpulist /sys/devices/system/node/node1/cpulist"), `0-${perMember - 1}\n${perMember}-${cpus - 1}`);
      const nodeDistance = await sh("cat /sys/devices/system/node/node0/distance");
      const busy = async () => memberJiffies(await sh("grep '^cpu[0-9]' /proc/stat"), perMember);
      // The only reader of the pagers' counters: their fault counts reset on every read.
      const meter = pagerMeter(options => vm.fabric.stats(options));
      // Take a window now, in call order, then look inside the guest. One shell
      // reads /proc/kw_what at a time: it holds one page number for every reader.
      let sampling = Promise.resolve();
      const sample = (window, options) => {
        const taken = window.take();
        const job = sampling.then(async () => lookInside(await taken, sh, { perMember, ...options }));
        sampling = job.catch(() => {});
        return job;
      };
      const liveSeconds = Number(process.env.PAIR_LIVE_SECONDS ?? 5);
      const live = process.env.PAIR_LIVE && await liveSampler({ path: process.env.PAIR_LIVE, seconds: liveSeconds, meter, sample, booted, log,
        start: { script: fileURLToPath(self), cpus, perMember, transport: !remote ? "unix" : vm.fabric.transport.kind } });
      try {
        const digests = new Map();
        /**
         * Time `command` and count the pages both pagers fetched for it. Its
         * last output line must be the sha256 of its work; phases sharing
         * `work` must agree on it. `hottest` also returns that many hot pages
         * of each side. `faultOffsets` asks both pagers for a four-byte
         * histogram of the pages they report as hot.
         */
        async function measure(name, command, { work = name, hottest, faultOffsets = false } = {}) {
          if (typeof faultOffsets !== "boolean") throw new TypeError("Expected a boolean faultOffsets option");
          // The live file's phase starts and ends at the reads next to this window's.
          live?.cut(name);
          const window = await meter.open({ faultOffsets });
          const [busyBefore, started] = [await busy(), performance.now()];
          const digest = (await sh(command)).split("\n").at(-1);
          const seconds = Math.round((performance.now() - started) / 10) / 100;
          const closed = window.close();
          live?.cut(null);
          const [counts, busyAfter] = [await closed, await busy()];
          checkWork(digests, name, work, digest);
          return { phase: name, work, digest, seconds, waits: counts.waited, waitSeconds: Math.round(counts.waitNs / 1e7) / 100,
            sentMiB: Math.round(counts.wireBytesSent / 1048576), readFaults: counts.readFaults, writeFaults: counts.writeFaults,
            busyJiffies: busyAfter.map((n, i) => n - busyBefore[i]),
            ...(hottest && { hottest: counts.hottest.flatMap(side => side.slice(0, hottest)) }),
            ...(faultOffsets && { faultOffsets: counts.faultOffsets }) };
        }
        const report = () => ({ kernel: { path: kernelPath, sha256: createHash("sha256").update(kernel).digest("hex") }, kernelArgs: kernelArgs.join(" "),
          policy, guest: { cpus, perMember, memoryMiB, transport: !remote ? "unix" : `${vm.fabric.transport.kind} ${vm.fabric.transport.paging ?? "streams"} to ${address}`, jit: process.env.GUEST_JIT !== "0", nodeDistance },
          // Live samples run guest shells beside the measured commands.
          ...(live && { liveSampleSeconds: liveSeconds }) });
        const result = await body({ vm, sh, measure, report, meter, sample, cpus, perMember, log,
          masks: { primary: cpuMask(0, perMember), secondary: cpuMask(perMember, perMember) } });
        await live?.stop();
        return result;
      } catch (error) {
        // No last look inside a guest that may have stopped answering.
        await live?.stop({ last: false });
        throw error;
      }
    } finally { await vm.stop(); }
  } finally {
    for (const disk of disks) disk.close();
    // A child ended by a signal has a signalCode and no exitCode.
    if (child.exitCode === null && child.signalCode === null) {
      const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
      try { await once(child, "exit"); }
      finally { clearTimeout(deadline); }
    }
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * The PAIR_LIVE file: a start line, then one line per interval of what both
 * members did, cut every `seconds` and whenever cut() names the next phase.
 */
async function liveSampler({ path, seconds, meter, sample, booted, log, start }) {
  const window = await meter.open();
  let { busy, kwmove, at: last } = await sample(window, { top: 0 });
  let phase = null, stopped = false, timer, chain = Promise.resolve();
  const write = record => appendFile(path, JSON.stringify(record) + "\n");
  const round = (n, places) => Math.round(n * 10 ** places) / 10 ** places;
  await write({ type: "start", at: new Date().toISOString(), seconds, ...start });
  const schedule = () => { timer = setTimeout(() => cut(phase), seconds * 1000); };
  // End the current interval with a read now and start `next`; the line is written once the guest has been asked about it.
  function cut(next) {
    clearTimeout(timer);
    if (stopped) return chain;
    const taken = sample(window, { top: 10 }), interval = phase;
    phase = next;
    chain = chain.then(async () => {
      const s = await taken, faults = s.readFaults + s.writeFaults;
      const record = { type: "sample", t: round((s.at - booted) / 1000, 1), dt: round((s.at - last) / 1000, 2), phase: interval,
        faults, readFaults: s.readFaults, writeFaults: s.writeFaults, sideFaults: [s.primaryFaults, s.secondaryFaults], waits: s.waited, waitUs: s.waited ? round(s.waitNs / s.waited / 1000, 1) : 0,
        sentMiB: round(s.wireBytesSent / 1048576, 2), busyJiffies: s.busy.map((n, i) => n - busy[i]),
        kwmove: Object.fromEntries(Object.entries(s.kwmove).map(([key, value]) => [key, value - (kwmove[key] ?? 0)])),
        top: s.units.map(unit => ({ unit: unit.page, share: share(unit.faults, faults), faults: unit.faults, bySide: unit.bySide, ...(unit.pages && { holds: holds(unit.pages) }) })),
        kinds: kindShares(addKinds({}, s.units), faults) };
      [busy, kwmove, last] = [s.busy, s.kwmove, s.at];
      await write(record);
    }).catch(error => log(`[live] sample failed: ${error.message}`));
    schedule();
    return chain;
  }
  schedule();
  return { cut, async stop({ last = true } = {}) {
    if (last) await cut(phase);
    stopped = true;
    clearTimeout(timer);
    await write({ type: "stop", t: round((performance.now() - booted) / 1000, 1) }).catch(() => {});
  } };
}
