import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { unwatchFile, watchFile } from "node:fs";
import { mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { tar } from "../../../test/root-tar.mjs";
import { control, target } from "./support/root-lifetime-boundaries.mjs";

const boundaries = new URL("./support/root-lifetime-boundaries.mjs", import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith("/guest/src/root-image.ts") && specifier === "./native-job.ts") {
    return { url: new URL("../../guest/test/support/root-image-builder.mjs", import.meta.url).href, shortCircuit: true };
  }
  if (context.parentURL?.endsWith("/cli/src/fleet.ts") && ["./enrollment.ts", "@fabric/guest/rdma"].includes(specifier) ||
      context.parentURL?.endsWith("/cli/src/span-open.ts") && specifier === "./span.ts") {
    return { url: boundaries, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { prepareRoot } = await import("@fabric/guest/root-image");
const { openFleet, runFleet } = await import("../src/fleet.ts");
const { openSpan } = await import("../src/span-open.ts");
hooks.deregister();

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "fabric-root-lifetime-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const archive = join(home, "root.tar"), cacheDir = join(home, "roots");
  await writeFile(archive, tar([{ path: "version", data: "one" }]));
  const root = await prepareRoot(archive, { cacheDir });
  await root[Symbol.asyncDispose]();
  return { home, archive, cacheDir, sha256: root.sha256,
    replace: () => writeFile(archive, tar([{ path: "version", data: "two".repeat(1000) }])) };
}

async function stamp(image) {
  await using file = await open(image);
  const bytes = Buffer.alloc(32);
  await file.read(bytes, 0, bytes.length, 0);
  return bytes.toString("hex");
}

async function pins(cacheDir) {
  return (await readdir(cacheDir)).filter(name => name.endsWith(".pin")).map(name => join(cacheDir, name, "root.img"));
}

function transfer() {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  control.send = async image => { entered.resolve(image); await resume.promise; };
  control.schedule = async (jobs, options) => {
    const [source] = await options.rootRdma({ builder: options.rootBuilder }, jobs[0].root, target, options.signal);
    assert.ok(source);
    const sent = await source.send([1234], "fixture-secret", options.signal);
    if ("reason" in sent) throw new Error(sent.reason);
    return [{ outcome: { status: "done", exitCode: 0, stdout: "", stderr: "", truncated: { stdout: false, stderr: false },
      receipt: { kind: "guest", provider: { id: target.id, name: "fixture" },
        backend: { kind: "native-vm" }, placement: { onlineCpus: 1, memoryMiB: 512 }, timings: { execMs: 1 } } }, refusals: [] }];
  };
  return { entered, resume };
}

test("disposing a prepared fleet waits for its pending cached-image transfer", async t => {
  const { home, archive, cacheDir, sha256, replace } = await fixture(t);
  const { entered, resume } = transfer();
  const fleet = await openFleet({ home, signal: t.signal, roots: true });
  t.after(() => { resume.resolve(); return fleet[Symbol.asyncDispose](); });
  await fleet.attach({ archive });
  const running = fleet.schedule({ command: ["true"], size: {} }, { signal: t.signal });
  const image = await entered.promise;
  let closed = false;
  const closing = fleet[Symbol.asyncDispose]().then(() => { closed = true; });
  await replace();
  await using next = await prepareRoot(archive, { cacheDir });
  assert.equal(await stamp(image), sha256);
  assert.equal(closed, false);
  await assert.rejects(fleet.schedule({ command: ["true"], size: {} }, { signal: t.signal }), /prepared fleet is closed/);
  resume.resolve();
  await running;
  await closing;
  await assert.rejects(stat(image), { code: "ENOENT" });
});

for (const fail of [false, true]) {
  test(`single-job scheduling retains its image until transfer ${fail ? "failure" : "completion"}`, async t => {
    const { home, archive, cacheDir, sha256, replace } = await fixture(t);
    const { entered, resume } = transfer();
    t.after(() => resume.resolve());
    const reason = new Error("controlled transfer failure");
    t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
    const exits = [];
    const running = runFleet({ root: archive, command: ["true"], size: {} }, undefined, undefined,
      { signal: t.signal, stdout: async () => {}, stderr: async () => {}, report: () => {} }, { mounts: [], deadlineMs: 60_000,
        job: { id: "transfer", update() {}, exited(code) { exits.push(code); } } });
    const outcome = fail ? assert.rejects(running, error => error === reason) : running;
    const image = await entered.promise;
    await replace();
    await using next = await prepareRoot(archive, { cacheDir });
    assert.equal(await stamp(image), sha256);
    if (fail) resume.reject(reason);
    else resume.resolve();
    assert.equal(await outcome, fail ? undefined : 0);
    assert.deepEqual(exits, fail ? [] : [0]);
    await assert.rejects(stat(image), { code: "ENOENT" });
  });
}

for (const failOpen of [false, true]) {
  test(`a span keeps its root until member cleanup after ${failOpen ? "failed open" : "close"}`, async t => {
    const { home, archive, cacheDir, sha256, replace } = await fixture(t);
    const ready = Promise.withResolvers(), ended = Promise.withResolvers();
    ready.promise.catch(() => {});
    control.opened = Promise.withResolvers();
    t.after(() => ended.resolve());
    control.span = {
      ready: () => ready.promise, ended: () => ended.promise,
      close: async () => { await ended.promise; return { records: [], members: [] }; },
    };
    const opening = openSpan({ home, root: archive, signal: t.signal, agent: async () => new Uint8Array(1) });
    const reason = new Error("controlled member startup failure");
    const failed = failOpen ? assert.rejects(opening, error => error === reason) : undefined;
    // Member readiness is gated after the real preparation has acquired its image.
    await control.opened.promise;
    const [image] = await pins(cacheDir);
    assert.ok(image);
    const released = Promise.withResolvers();
    const pin = dirname(image);
    watchFile(pin, { interval: 50 }, current => {
      if (current.nlink === 0) released.resolve();
    });
    t.after(() => unwatchFile(pin));
    let closing;
    if (failOpen) { ready.reject(reason); await failed; }
    else { ready.resolve([]); closing = (await opening).close(); }
    await replace();
    await using next = await prepareRoot(archive, { cacheDir });
    assert.equal(await stamp(image), sha256);
    ended.resolve();
    if (closing) await closing;
    await released.promise;
    await assert.rejects(stat(dirname(image)), { code: "ENOENT" });
    await assert.rejects(stat(image), { code: "ENOENT" });
  });
}

test("a span that fails before member startup releases its acquired root", async t => {
  const { home, archive, cacheDir } = await fixture(t);
  await assert.rejects(openSpan({ home, root: archive, origin: "missing", signal: t.signal, agent: async () => new Uint8Array(1) }), /origin must name/);
  // The rejection is delivered after the preparation scope has disposed its pin.
  assert.deepEqual(await pins(cacheDir), []);
});

for (const cancel of [false, true]) {
  test(`openSpan interrupts a cached root filesystem stall on ${cancel ? "caller cancellation" : "its admission deadline"}`, async t => {
    const { home, archive, cacheDir } = await fixture(t);
    const stall = join(home, "stall.cjs"), marker = join(home, "lookup");
    await writeFile(stall, `
      const fs = require("node:fs/promises");
      const realpath = fs.realpath;
      fs.realpath = function(path, ...args) {
        if (path === ${JSON.stringify(archive)} && process.argv[4] === "cache") {
          require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return realpath(path, ...args);
      };
      require("node:module").syncBuiltinESMExports();
    `);
    const prior = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--require="${stall}"`;
    t.after(() => {
      if (prior === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prior;
    });
    const timer = new AbortController(), caller = new AbortController();
    const deadlineMs = cancel ? 1_800_000 : 30_000;
    t.mock.method(performance, "now", () => 100);
    const timeout = t.mock.method(AbortSignal, "timeout", () => timer.signal);
    const entered = Promise.withResolvers();
    watchFile(marker, { interval: 50 }, info => { if (info.nlink) entered.resolve(); });
    t.after(() => unwatchFile(marker));
    const opening = openSpan({ home, root: archive, deadlineMs, signal: caller.signal, origin: "missing" });
    await Promise.race([entered.promise, opening]);
    if (cancel) caller.abort(new Error("cancel cache lookup"));
    else timer.abort();
    await assert.rejects(opening, cancel ? /cancel cache lookup/ : /Admission deadline elapsed reading local --root/);
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[deadlineMs]]);
    assert.deepEqual(await pins(cacheDir), []);
  });
}

test("a cache miss leaves only the rest of the root deadline for the digest", async t => {
  const { home, archive, replace } = await fixture(t);
  await replace();
  let now = 10_000;
  t.mock.method(performance, "now", () => now);
  const timeout = t.mock.method(AbortSignal, "timeout", () => {
    now += 5_000;
    return new AbortController().signal;
  });
  await using fleet = await openFleet({ home, roots: true, signal: t.signal, rootDeadline: 30_000 });
  await fleet.attach({ archive });
  assert.equal(fleet.root.archiveBytes, (await stat(archive)).size);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[20_000], [15_000]]);
});
