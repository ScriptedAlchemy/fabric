import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { selectTransports } from "@fabric/contract/transports";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { config, distribution, engine, floorMiB, localLink, mib, op, request, requirePageSize,
  resources, snapshot, timingFields } from "./common.mjs";

const settings = await config(process.argv[2]);
const directory = fabricHome();
const key = await providerIdentity();
const remote = (path, body) => request(settings.peer, key, `/peer-link/${path}`, body);
const baselineRoot = pathToFileURL(settings.baseline + "/");
const clock = process.hrtime.bigint;
const elapsed = start => Number(clock() - start) / 1000;
const spinUs = 25;
const flags = { read: true, write: false, truncate: false, append: false };
const samples = Number(process.env.PEER_LINK_READS ?? 10_000);
const warmups = Number(process.env.PEER_LINK_WARMUPS ?? 1_000);
assert.ok(Number.isSafeInteger(samples) && samples > 0 && Number.isSafeInteger(warmups) && warmups >= 0);
requirePageSize();
await resources(directory);
const binding = engine();

function pathArgs(handle, offset = 0n, size = 0, spin = 0) {
  return [handle.scope, handle.id, offset, size, spin];
}

function readOn(link, handle, size, spin, offset = 0n, operation = op.read) {
  const output = Buffer.alloc(size);
  const timings = Buffer.alloc(timingFields.length * 8);
  const result = link.invoke(operation, ...pathArgs(handle, offset, size, spin), output, timings);
  return Promise.resolve(result).then(length => ({ length, output, timings }));
}

async function openNative({ checks = false, wrongProof = false, pollPolicy } = {}) {
  const local = [localLink(settings)];
  const selected = await selectTransports(local, settings.peer, { kind: "rocev2" });
  const lane = selected.candidates[0];
  assert.equal(lane?.kind, "rocev2");
  assert.equal(lane.local, settings.local);
  assert.equal(lane.remote, settings.peerAddress);
  const { token } = await remote("grant", { checks });
  assert.match(token, /^[0-9a-f]{64}$/);
  const { id, port, key: secret, mounts } = await remote("admit", { token, pollPolicy, sender: lane.local, receiver: lane.remote });
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535);
  assert.ok(Array.isArray(mounts) && mounts.length === (checks ? 4 : 1));
  for (const { id, scope } of mounts) {
    assert.ok(Number.isSafeInteger(id) && id > 0 && id <= 16 && Number.isSafeInteger(scope) && scope > 0 && scope <= 0xffffffff);
  }
  const laneKey = Buffer.from(secret, "hex");
  const start = credential => binding.start(lane.local, lane.remote, port, credential);
  let bad;
  if (wrongProof) {
    const wrong = Buffer.from(laneKey);
    wrong[0] ^= 1;
    const rejected = start(wrong);
    const result = await rejected.ready.then(() => undefined, error => error.errno);
    assert.equal(result, 13);
    bad = await rejected.closed;
    assert.equal(bad.reservedBytes, 0);
  }
  const link = start(laneKey);
  try { await link.ready; }
  catch (error) {
    await link.closed;
    throw error;
  }
  return { id, link, mounts, bad };
}

async function openBaseline(depth) {
  const { openMountChannel } = await import(new URL("packages/cli/dist/src/mounted-rdma.js", baselineRoot));
  const { requestFileGrant } = await import(new URL("packages/client/dist/src/file-grants.js", baselineRoot));
  const { openSharedFilesystem } = await import(new URL("packages/client/dist/src/filesystem-client.js", baselineRoot));
  const { rootRdmaHelper } = await import(new URL("packages/guest/dist/src/rdma.js", baselineRoot));
  const helper = await rootRdmaHelper(new URL("dist/node/", baselineRoot));
  assert.ok(helper);
  const scope = new AbortController();
  const opened = [];
  try {
    for (let i = 0; i < depth; i++) {
      const grant = await requestFileGrant(settings.peer, key, { export: "phase-zero", audience: key.id,
        job: randomUUID(), mode: "ro" }, scope.signal);
      const channel = await openMountChannel(settings.peer, key, grant, helper, floorMiB, scope.signal,
        helper.interfaces.filter(link => link.address === settings.local));
      assert.ok(channel, "Cannot open the installed RoCEv2 mount path");
      assert.deepEqual(channel.link, { sender: settings.local, receiver: settings.peerAddress });
      const filesystem = openSharedFilesystem(grant, { ...grant, fetch: channel.bind(grant, scope.signal), signal: scope.signal });
      opened.push({ channel, filesystem });
      opened[i].file = await filesystem.open("/source", flags);
    }
  } catch (error) {
    scope.abort();
    await Promise.all(opened.map(entry => entry.channel.close()));
    throw error;
  }
  return {
    read: (index, size) => opened[index].file.read(0, size),
    async close() {
      try { await Promise.all(opened.map(entry => entry.filesystem.close())); }
      finally {
        scope.abort();
        await Promise.all(opened.map(entry => entry.channel.close()));
      }
    },
  };
}

function difference(before, after, field) {
  if (before?.[field] === undefined || after?.[field] === undefined) return undefined;
  return after[field] - before[field];
}

function sched(before, after) {
  const result = {};
  for (const thread of ["main", "progress"]) {
    if (before[thread]?.tid && before[thread].tid === after[thread]?.tid) {
      result[thread] = difference(before[thread], after[thread], "runnableWaitNs");
    }
  }
  return result;
}

function verify(length, output, size, byte = 0x53) {
  assert.equal(length, size);
  assert.equal(output[0], byte);
  assert.equal(output[length - 1], byte);
}

async function arm({ mode, size, depth, spin, pollPolicy, paceMs = 0,
  count = samples, warmCount = warmups, restMs = 0 }) {
  const native = mode === "installed" ? undefined : await openNative({ pollPolicy });
  const installed = mode === "installed" ? await openBaseline(depth) : undefined;
  const { id, link, mounts } = native ?? {};
  const handle = mode === "echo" ? { scope: 0, id: 0 } : mounts?.[0];
  const output = Array.from({ length: depth }, () => Buffer.alloc(size));
  const timing = output.map(() => Buffer.alloc(timingFields.length * 8));
  const operation = mode === "echo" ? op.echo : op.read;
  const outputs = { apiUs: [], syntheticGapUs: [], wireAndPollUs: [] };
  const row = { mode, size, depth, paceMs, spin, pollPolicy, warmups: warmCount, samples: count, restMs,
    sender: settings.local, receiver: settings.peerAddress };
  for (const field of timingFields) outputs[field] = [];
  let previous;
  function read(index, measured) {
    const start = clock();
    const settle = (length, buffer) => {
      const total = elapsed(start);
      verify(length, buffer, size);
      if (!measured) return;
      outputs.apiUs.push(total);
      if (installed) return;
      const values = timingFields.map((field, i) => {
        const value = Number(timing[index].readBigUInt64LE(i * 8));
        const actual = field === "spinHit" || field === "requesterWakes" ? value : value / 1000;
        outputs[field].push(actual);
        return actual;
      });
      outputs.wireAndPollUs.push(Math.max(0, values[1] - values[0] - values[2]));
    };
    if (installed) return installed.read(index, size).then(buffer => settle(buffer.length, buffer));
    const value = link.invoke(operation, ...pathArgs(handle, 0n, size, spin && depth === 1 ? spinUs : 0), output[index], timing[index]);
    if (typeof value === "number") return settle(value, output[index]);
    return value.then(length => settle(length, output[index]));
  }
  async function run(count, measured) {
    for (let i = 0; i < count; i += depth) {
      if (paceMs) await delay(paceMs);
      if (measured && paceMs) {
        const started = clock();
        if (previous) outputs.syntheticGapUs.push(Number(started - previous) / 1000);
        previous = started;
      }
      const batch = [];
      for (let j = 0; j < depth && i + j < count; j++) {
        const reading = read(j, measured);
        if (reading) batch.push(reading);
      }
      if (link && spin && depth > 1) link.spin(spinUs);
      if (batch.length) await Promise.all(batch);
    }
  }
  try {
    await run(warmCount, false);
    const [localBefore, remoteBefore] = await Promise.all([snapshot(directory, link), remote("snapshot", { id })]);
    const started = clock();
    if (restMs) await delay(restMs);
    await run(count, true);
    const runMs = elapsed(started) / 1000;
    const [localAfter, remoteAfter] = await Promise.all([snapshot(directory, link), remote("snapshot", { id })]);
    return {
      ...row,
      runMs,
      metrics: Object.fromEntries(Object.entries(outputs).filter(([, values]) => values.length)
        .map(([field, values]) => [field, distribution(values)])),
      localBefore, remoteBefore, localAfter, remoteAfter,
      schedulerWaitNs: { requester: sched(localBefore, localAfter), exporter: sched(remoteBefore, remoteAfter) },
      meanSpinHit: link && count ? outputs.spinHit.reduce((a, b) => a + b, 0) / count : undefined,
      requesterWakeEvents: difference(localBefore.native, localAfter.native, "wakes"),
      exporterWakeEvents: difference(remoteBefore.native, remoteAfter.native, "wakes"),
      exporterAuthNs: difference(remoteBefore.native, remoteAfter.native, "authNs"),
      exporterPostNs: difference(remoteBefore.native, remoteAfter.native, "postNs"),
      nonblockingUnsupported: difference(remoteBefore.native, remoteAfter.native, "unsupportedNowait"),
      nonblockingCacheMiss: difference(remoteBefore.native, remoteAfter.native, "uncachedNowait"),
    };
  } finally {
    if (native) {
      link.stop();
      await link.closed;
      await remote("drop", { id }).catch(() => {});
    }
    await installed?.close();
  }
}

async function strongerCheck() {
  const { id, link, mounts: [source, writable, expiring, blocked], bad } = await openNative({ checks: true, wrongProof: true });
  const results = { wrongLaneCredential: bad };
  const data = (handle, size = 4096) => readOn(link, handle, size, 0);
  const control = (operation, handle, offset = 0n) => readOn(link, handle, 0, 0, offset, operation);
  const inspect = () => remote("snapshot", { id });
  async function refuse(pending, errno) {
    return pending.then(() => { throw new Error(`Expected errno ${errno}`); }, error => {
      assert.equal(error.errno, errno);
      return { errno, bytes: 0 };
    });
  }
  function bufferIs(reading, byte) {
    assert.equal(reading.output.subarray(0, reading.length).equals(Buffer.alloc(reading.length, byte)), true);
    return { bytes: reading.length, value: byte };
  }
  try {
    assert.equal((await inspect()).native.rejectedProofs, 1);
    const [a, b] = await Promise.all([data(source), data(writable)]);
    assert.equal(a.length, 4096);
    assert.equal(b.length, 4096);
    results.isolation = { first: bufferIs(a, 0x53), second: bufferIs(b, 0x7d),
      firstAgainstSecond: await refuse(data({ ...source, id: writable.id }), 9),
      secondAgainstFirst: await refuse(data({ ...writable, id: source.id }), 9),
      readOnlyTruncate: await refuse(control(op.truncate, source), 13) };
    const [old] = await Promise.all([data(writable), control(op.truncate, writable, 1000n)]);
    assert.equal(old.length, 4096);
    const short = await data(writable);
    assert.equal(short.length, 1000);
    results.truncate = { beforeTruncate: bufferIs(old, 0x7d), afterTruncate: bufferIs(short, 0x7d) };
    const [beforeClose] = await Promise.all([data(writable), control(op.close, writable)]);
    assert.equal(beforeClose.length, 1000);
    const afterClose = await refuse(data(writable), 9);
    const closeState = await inspect();
    assert.ok(closeState.native.descriptors <= 3);
    results.close = { beforeClose: bufferIs(beforeClose, 0x7d), afterClose, state: closeState.native };
    let live;
    let expired;
    for (;;) {
      try { live = await data(expiring); }
      catch (error) {
        assert.equal(error.errno, 110);
        expired = { errno: error.errno, bytes: 0 };
        break;
      }
      await delay(1);
    }
    assert.ok(live, "The expiry race needs a successful pre-expiry read");
    const expiredState = await inspect();
    assert.equal(expiredState.native.descriptors, 2);
    results.lease = { lastRead: bufferIs(live, 0x53), firstRefusal: expired, state: expiredState.native };
    const [child, concurrent] = await Promise.all([remote("child", { id }), data(source)]);
    assert.equal(child.stdout, "child finished");
    assert.ok(child.native.reservedBytes > 0);
    results.fork = { child: child.stdout, read: bufferIs(concurrent, 0x53), registeredBytes: child.native.reservedBytes };
    const interrupted = refuse(data(blocked, mib), 107);
    let during;
    do { during = await inspect(); } while (!during.native.busySlots);
    assert.equal(during.reserved, true);
    assert.equal(during.native.descriptors, 2);
    const dropped = await remote("drop", { id });
    const read = await interrupted;
    const closed = await link.closed;
    const ended = await inspect();
    for (const state of [dropped.native, closed, ended.closed.native]) {
      assert.equal(state.reservedBytes, 0);
      assert.equal(state.busySlots, 0);
      assert.equal(state.descriptors, 0);
    }
    assert.equal(ended.reserved, false);
    assert.equal(ended.closed.reserved, false);
    results.laneLoss = { read, during: during.native, requester: closed, exporter: ended.closed.native, reserved: ended.reserved };
    return results;
  } finally {
    link.stop();
    await link.closed;
    await remote("drop", { id }).catch(() => {});
  }
}

async function wasm() {
  const { createKernel } = await import("unkernel");
  const kernelPath = resolve(new URL("../../", import.meta.url).pathname, "build/unkernel.wasm");
  const kernel = await readFile(kernelPath);
  const program = await readFile(process.env.PEER_LINK_GUEST_READ ?? resolve(kernelPath, "../peer-link/guest-read"));
  const guest = await createKernel({ kernel, memoryMiB: 128, cpus: 1, worker: true });
  let native;
  try {
    const installed = await guest.exec("sh", ["-ec", "cat >/tmp/peer-link-read; chmod 700 /tmp/peer-link-read"], { input: program });
    assert.equal(installed.exitCode, 0, installed.stderr);
    native = await openNative();
    const { id, link, mounts: [handle] } = native;
    const callbackUs = [], hostApiUs = [];
    const bytes = Buffer.alloc(4096), timings = Buffer.alloc(timingFields.length * 8);
    const stat = { type: "file", mode: 0o444, uid: 0, gid: 0, size: mib, ino: 2n, nlink: 1, version: 1 };
    const root = { type: "dir", mode: 0o755, ino: 1n };
    const file = {
      async read(offset, size) {
        const start = clock();
        assert.equal(size, 4096);
        const apiStart = clock();
        const value = link.invoke(op.read, ...pathArgs(handle, BigInt(offset), size, spinUs), bytes, timings);
        const length = typeof value === "number" ? value : await value;
        const api = elapsed(apiStart);
        verify(length, bytes, 4096);
        const output = bytes.subarray(0, length);
        hostApiUs.push(api);
        callbackUs.push(elapsed(start));
        return output;
      },
    };
    await guest.mount("/work", { getattr: path => path === "/" ? root : stat,
      readdir: () => [{ name: "source", type: "file", ino: 2n }], open: () => file });
    const warm = await readOn(link, handle, 4096, spinUs);
    verify(warm.length, warm.output, 4096);
    const [localBefore, remoteBefore] = await Promise.all([snapshot(directory, link), remote("snapshot", { id })]);
    const started = clock();
    const result = await guest.exec("/tmp/peer-link-read", []);
    const commandUs = elapsed(started);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(callbackUs.length, 1);
    const measured = /^4096 (\d+)\s*$/.exec(result.stdout);
    assert.ok(measured, result.stdout);
    return {
      mode: "wasm", bytes: 4096, samples: 1, syscallUs: Number(measured[1]) / 1000, commandUs,
      hostApiUs: hostApiUs[0], jsCallbackUs: callbackUs[0], callbackOutsideApiUs: callbackUs[0] - hostApiUs[0],
      sender: settings.local, receiver: settings.peerAddress, localBefore, remoteBefore,
      localAfter: await snapshot(directory, link), remoteAfter: await remote("snapshot", { id }),
    };
  } finally {
    await guest.stop();
    if (native) {
      native.link.stop();
      await native.link.closed;
      await remote("drop", { id: native.id }).catch(() => {});
    }
  }
}

const selection = process.argv[3];
if (selection === "check") {
  console.log(JSON.stringify({ mode: "checks", sender: settings.local, receiver: settings.peerAddress, results: await strongerCheck() }));
} else if (selection === "wasm") {
  console.log(JSON.stringify(await wasm()));
} else if (selection === "quick") {
  for (const mode of ["native", "installed", "echo"]) {
    console.log(JSON.stringify(await arm({ mode, size: 4096, depth: 1, spin: true })));
  }
} else if (selection === "matrix") {
  for (const size of [4096, mib]) {
    for (const paceMs of [0, 1]) {
      for (const depth of [1, 4]) {
        console.log(JSON.stringify(await arm({ mode: "native", size, depth, paceMs, spin: true })));
      }
    }
  }
} else if (selection === "poll") {
  const schedules = [
    { paceMs: 1, count: 2000, warmCount: 40 },
    { paceMs: 10, count: 300, warmCount: 20 },
    { paceMs: 100, count: 100, warmCount: 12 },
    { paceMs: 0, count: 0, warmCount: 0, restMs: 3000 },
  ];
  for (const schedule of schedules) {
    for (const pollPolicy of [200, 1000, 5000, 20000, "adaptive", "open"]) {
      console.log(JSON.stringify(await arm({ mode: "native", size: 4096, depth: 1, spin: true, pollPolicy, ...schedule })));
    }
  }
} else {
  throw new Error("Choose quick, matrix, poll, check or wasm");
}
