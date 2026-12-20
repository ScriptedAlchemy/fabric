import "../../../test/private-home.mjs";
import { UsageError } from "../src/usage.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { control } from "./support/fleet-image-boundaries.mjs";

const groupsBoundaries = new URL("./support/groups-boundaries.mjs", import.meta.url).href;
const fleetBoundaries = new URL("./support/fleet-image-boundaries.mjs", import.meta.url).href;
const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith("/cli/src/groups.ts") && ["./fleet.ts", "./share.ts"].includes(specifier)) {
    return { url: groupsBoundaries, shortCircuit: true };
  }
  if (context.parentURL?.endsWith("/cli/src/fleet.ts") && ["./enrollment.ts", "@fabric/guest/rdma", "./build-dir.ts"].includes(specifier)) {
    return { url: fleetBoundaries, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { groupsCommand, parseGroupPlan } = await import("../src/groups.ts");
const { calls, exports } = await import(groupsBoundaries);
loader.deregister();

const digest = contents => createHash("sha256").update(contents).digest("hex");
const provider = (letter, name) => ({ id: "SHA256:" + letter.repeat(64), name });
const alpha = provider("a", "alpha");
const beta = provider("b", "beta");
const group = (id, fields = {}) => ({ id, command: ["/bin/echo", "space and ;", ""], cpus: 2, memoryMiB: 512, outputs: [{ path: "proof" }], ...fields });

function done(index, provider, exitCode = 0) {
  return { index, provider, elapsedMs: 300, refusals: [], outcome: { status: "done", exitCode,
    stdout: "guest stdout", stderr: "guest stderr", truncated: { stdout: false, stderr: false },
    receipt: { kind: "guest", job: `job-${index}`, provider, backend: { kind: "native-vm" },
      timings: { queuedMs: 0, bootMs: 10, execMs: 20, stopMs: 5 } } } };
}

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "fabric-groups-test-"));
  const out = join(parent, "result"), file = join(parent, "plan.json");
  t.after(() => rm(parent, { recursive: true, force: true }));
  control.views = [beta, alpha].map(provider => ({ state: "ready",
    capabilities: { ...provider, architecture: "arm64", backends: [{ kind: "native-vm" }] } }));
  control.jobs = [];
  control.schedule = undefined;
  calls.images.length = 0;
  calls.withdrawals.length = 0;
  calls.onWithdraw = undefined;
  exports.clear();
  const run = async (groups, signal = t.signal, workspace, providers) => {
    await writeFile(file, JSON.stringify({ groups, providers }));
    const stdout = [];
    const writer = t.mock.method(process.stdout, "write", chunk => { stdout.push(chunk); return true; });
    try {
      const code = await groupsCommand([file, "--image", "fixture:current", "--out", out, "--deadline", "12m", "--json", ...(workspace ? ["--workspace", workspace] : [])], signal);
      return { code, result: JSON.parse(stdout.join("")) };
    } finally {
      writer.mock.restore();
    }
  };
  return { out, run, parent };
}

test("groups submits literal argv in private native guests and publishes verified files in plan order", async t => {
  const { out, run, parent } = await fixture(t);
  t.mock.method(performance, "now", () => exports.size * 1000);
  const plan = [
    group("first", { provider: "alpha", outputs: [{ path: "proof", sha256: digest("one") }] }),
    group("second", { outputs: [{ path: "nested/proof" }] }),
    group("third", { provider: beta.id, outputs: [] }),
  ];
  control.schedule = async (jobs, options) => {
    assert.equal(options.deadlineMs, 717_000, "all three publications count against admission");
    assert.deepEqual(options.providers, new Set([beta.id, alpha.id]));
    assert.deepEqual(jobs.map(job => job.where), [{ kind: "provider", id: alpha.id }, { kind: "any" }, { kind: "provider", id: beta.id }]);
    for (const [index, job] of jobs.entries()) {
      assert.deepEqual([job.command, ...job.args], plan[index].command);
      assert.equal(job.backend, "native-vm");
      assert.equal(job.architecture, "arm64");
      assert.equal(job.root.sha256, "1".repeat(64));
      assert.equal(job.cwd, "/work");
      assert.deepEqual(job.env, { PATH: "/bin" });
      assert.equal(job.user, "1000");
      assert.equal(job.cpus, 2);
      assert.equal(job.memoryMiB, 512);
      assert.equal(job.mounts.length, 1);
      assert.deepEqual(job.mounts[0], { export: job.mounts[0].export, at: "/out", mode: "rw" });
    }
    assert.equal(new Set(jobs.map(job => job.mounts[0].export)).size, plan.length);
    const mounts = jobs.map(job => exports.get(job.mounts[0].export));
    assert.deepEqual(mounts.map(mount => mount.allow), [[alpha.id], [beta.id, alpha.id], [beta.id]]);
    assert.equal(new Set(mounts.map(mount => mount.directory)).size, plan.length);
    await writeFile(join(mounts[0].directory, "proof"), "one");
    await mkdir(join(mounts[1].directory, "nested"));
    await writeFile(join(mounts[1].directory, "nested", "proof"), "two");
    await assert.rejects(readdir(out), { code: "ENOENT" });
    return [done(2, beta), done(1, beta), done(0, alpha)];
  };

  const { code, result } = await run(plan);
  assert.equal(code, 0, JSON.stringify(result));
  assert.equal(result.published, true);
  assert.equal(result.elapsedMs >= 0, true);
  assert.equal(result.image.identity, "sha256:" + "2".repeat(64));
  assert.deepEqual(result.groups.map(group => group.id), ["first", "second", "third"]);
  assert.deepEqual(result.groups.map(group => group.provider), [alpha, beta, beta]);
  assert.equal(result.groups[1].outcome.receipt.job, "job-1");
  assert.equal(result.groups[1].outcome.receipt.timings.execMs, 20);
  assert.equal(result.groups[1].elapsedMs, 300);
  assert.deepEqual(result.groups.map(group => group.outputs), [
    [{ path: "proof", sha256: digest("one") }], [{ path: "nested/proof", sha256: digest("two") }], [],
  ]);
  assert.equal(await readFile(join(out, "first", "proof"), "utf8"), "one");
  assert.equal(await readFile(join(out, "second", "nested", "proof"), "utf8"), "two");
  assert.deepEqual(await readdir(out), ["first", "second", "third"]);
  assert.equal(calls.withdrawals.length, plan.length);
  assert.equal(exports.size, 0);
  assert.deepEqual((await readdir(parent)).sort(), ["plan.json", "result"]);
});

test("groups validates distinct safe IDs, argv, sizes and artifact paths, and freezes the accepted plan", () => {
  const parse = (...groups) => parseGroupPlan(JSON.stringify({ groups }));
  const plan = parse(group("build"));
  assert.throws(() => plan.groups.push(group("other")), TypeError);
  assert.throws(() => plan.groups[0].command[0] = "/new", TypeError);
  assert.throws(() => plan.groups[0].outputs[0].path = "new", TypeError);
  for (const [groups, why] of [
    [[group("x"), group("x")], /Duplicate group id/],
    [[group("Build"), group("build")], /Duplicate group id/],
    [[group("../unsafe")], /safe export name/],
    [[group("x", { command: [""] })], /command/],
    [[group("x", { cpus: 0 })], /cpus/],
    [[group("x", { memoryMiB: 127 })], /memoryMiB/],
    [[group("x", { outputs: undefined })], /outputs needs an array/],
    [[group("x", { outputs: [{ path: "proof", sha256: "bad" }] })], /sha256/],
    [[group("x", { outputs: [{ path: "/proof" }] })], /relative file path/],
    [[group("x", { outputs: [{ path: "sub/../proof" }] })], /relative file path/],
    [[group("x", { outputs: [{ path: "proof" }, { path: "proof/child" }] })], /both a file and a directory/],
  ]) assert.throws(() => parse(...groups), why);
});

test("groups keeps guest failures and output errors and never publishes a partial result", async t => {
  const { out, run, parent } = await fixture(t);
  const outside = join(parent, "outside");
  await writeFile(outside, "outside export");
  control.schedule = async jobs => {
    const [failed, lost, badDigest, extra, linked, missing, good] = jobs.map(job => exports.get(job.mounts[0].export).directory);
    await writeFile(join(failed, "proof"), "failed");
    await writeFile(join(lost, "proof"), "unconfirmed");
    await writeFile(join(badDigest, "proof"), "wrong");
    await writeFile(join(extra, "proof"), "correct");
    await writeFile(join(extra, "extra"), "undeclared");
    await symlink(outside, join(linked, "proof"));
    assert.deepEqual(await readdir(missing), []);
    await writeFile(join(good, "proof"), "good");
    return jobs.map((_, index) => index === 1
      ? { index, provider: beta, refusals: [], outcome: { status: "unknown", provider: beta.id, reason: "admission got no answer" } }
      : done(index, alpha, index === 0 ? 9 : 0));
  };

  const { code, result } = await run([group("failed"), group("lost"), group("digest", { outputs: [{ path: "proof", sha256: digest("correct") }] }),
    group("extra"), group("symlink"), group("missing"), group("good")]);
  assert.equal(code, 1);
  assert.equal(result.published, false);
  const [failed, lost, badDigest, extra, linked, missing, good] = result.groups;
  assert.equal(failed.error, "exit 9");
  assert.equal(failed.outcome.receipt.job, "job-0");
  assert.equal(failed.outcome.stderr, "guest stderr");
  assert.match(lost.error, /unknown · admission got no answer/);
  assert.match(badDigest.error, /SHA-256 mismatch/);
  assert.match(extra.error, /Unexpected output entry "extra"/);
  assert.match(linked.error, /Expected declared regular files/);
  assert.match(missing.error, /Missing output "proof"/);
  assert.deepEqual(good.outputs, [{ path: "proof", sha256: digest("good") }]);
  assert.equal(control.jobs.length, result.groups.length);
  assert.equal(calls.withdrawals.length, result.groups.length);
  assert.equal(exports.size, 0);
  assert.equal(await readFile(outside, "utf8"), "outside export");
  await assert.rejects(readdir(out), { code: "ENOENT" });
  assert.deepEqual((await readdir(parent)).sort(), ["outside", "plan.json"]);
});

test("groups publishes when GNU mv lacks --no-copy", { skip: process.platform !== "linux" && "needs Linux" }, async t => {
  const { out, run, parent } = await fixture(t);
  const path = process.env.PATH;
  await writeFile(join(parent, "mv"), '#!/bin/sh\necho "$1" > "$0.called"\nexit 1\n', { mode: 0o755 });
  process.env.PATH = parent + ":" + path;
  t.after(() => { process.env.PATH = path; });
  control.schedule = async ([job]) => {
    await writeFile(join(exports.get(job.mounts[0].export).directory, "proof"), "verified");
    return [done(0, alpha)];
  };
  const { code, result } = await run([group("build")]);
  assert.equal(await readFile(join(parent, "mv.called"), "utf8"), "--no-copy\n");
  assert.equal(code, 0, result.error);
  assert.equal(result.published, true);
  assert.equal(await readFile(join(out, "build", "proof"), "utf8"), "verified");
});

test("groups leaves an existing destination alone, including one created during the run", async t => {
  const { out, run, parent } = await fixture(t);
  await mkdir(out);
  await assert.rejects(run([group("build")]), /Output path already exists/);
  assert.deepEqual(calls.images, []);
  assert.deepEqual(control.jobs, []);
  await rm(out, { recursive: true });

  control.schedule = async ([job]) => {
    await writeFile(join(exports.get(job.mounts[0].export).directory, "proof"), "verified");
    await mkdir(out);
    return [done(0, alpha)];
  };
  const { code, result } = await run([group("build")]);
  assert.equal(code, 1);
  assert.equal(result.published, false);
  assert.match(result.error, /Output path already exists/);
  assert.deepEqual(result.groups[0].outputs, [{ path: "proof", sha256: digest("verified") }]);
  assert.deepEqual(await readdir(out), []);
  assert.equal(exports.size, 0);
  assert.deepEqual((await readdir(parent)).sort(), ["plan.json", "result"]);
});

test("groups verifies the owner bytes after withdrawal and refuses an unconfirmed withdrawal", async t => {
  const { out, run } = await fixture(t);
  control.schedule = async jobs => {
    for (const job of jobs) await writeFile(join(exports.get(job.mounts[0].export).directory, "proof"), "before withdrawal");
    return jobs.map((_, index) => done(index, alpha));
  };
  calls.onWithdraw = async ({ directory }) => {
    if (directory.endsWith("/unconfirmed")) throw new Error("export control unavailable");
    await writeFile(join(directory, "proof"), "final bytes");
  };
  const { code, result } = await run([group("flushed", { outputs: [{ path: "proof", sha256: digest("final bytes") }] }), group("unconfirmed")]);
  assert.equal(code, 1);
  assert.deepEqual(result.groups[0].outputs, [{ path: "proof", sha256: digest("final bytes") }]);
  assert.match(result.groups[1].error, /Could not withdraw \/out\. export control unavailable/);
  assert.equal(result.groups[1].outputs, undefined);
  assert.equal(exports.size, 0);
  await assert.rejects(readdir(out), { code: "ENOENT" });
});

test("groups refuses publication when the export is already gone at withdrawal", async t => {
  const { out, run } = await fixture(t);
  control.schedule = async () => [done(0, alpha)];
  calls.onWithdraw = ({ name }) => exports.delete(name);
  const { code, result } = await run([group("gone", { outputs: [] })]);
  assert.equal(code, 1);
  assert.equal(result.published, false);
  assert.match(result.groups[0].error, /withdrawal was not confirmed/);
  await assert.rejects(readdir(out), { code: "ENOENT" });
});

test("groups refuses to publish results when another publication holds its export name", async t => {
  const { out, run, parent } = await fixture(t);
  let replacement;
  control.schedule = async ([job]) => {
    const name = job.mounts[0].export;
    const original = exports.get(name);
    assert.match(original.publicationId, /^[a-f0-9-]{36}$/);
    replacement = { ...original, directory: parent, publicationId: randomUUID() };
    exports.set(name, replacement);
    return [done(0, alpha)];
  };
  const { code, result } = await run([group("replaced", { outputs: [] })]);
  assert.equal(code, 1);
  assert.equal(result.published, false);
  assert.match(result.groups[0].error, /withdrawal was not confirmed/);
  assert.equal(exports.get(replacement.name), replacement);
  await assert.rejects(readdir(out), { code: "ENOENT" });
});

test("groups withdraws its export after a cancelled schedule settles", async t => {
  const { out, run } = await fixture(t);
  const controller = new AbortController();
  const reason = new Error("user cancelled");
  const scheduled = Promise.withResolvers();
  const settle = Promise.withResolvers();
  control.schedule = async (_jobs, { signal }) => {
    assert.equal(signal, controller.signal);
    scheduled.resolve();
    await settle.promise;
    signal.throwIfAborted();
  };
  const running = run([group("build")], controller.signal);
  await scheduled.promise;
  controller.abort(reason);
  assert.equal(exports.size, 1);
  assert.equal(calls.withdrawals.length, 0);
  settle.resolve();
  await assert.rejects(running, error => error === reason);
  assert.equal(exports.size, 0);
  assert.equal(calls.withdrawals.length, 1);
  await assert.rejects(readdir(out), { code: "ENOENT" });
});

test("workspace selectors and source boundaries are checked before dispatch", async t => {
  const { run, parent } = await fixture(t);
  const plan = [group("compile", { changes: ["src"] })];
  await assert.rejects(run(plan), /require --workspace/);
  await assert.rejects(run(plan, t.signal, parent), /outside the source/);
  for (const changes of [["src", "src/file"], ["../x"], []]) {
    await assert.rejects(run([group("compile", { changes })], t.signal, parent), /changes/);
  }
  await assert.rejects(run([group("compile", { changes: ["src"], outputs: [{ path: ".fabric-changes.bin" }] })]), /reserved/);
  assert.deepEqual(control.jobs, []);
  assert.deepEqual(calls.images, []);
});

test("two groups can independently publish the same workspace path only with complete bundles", async t => {
  const { run, parent, out } = await fixture(t);
  const source = join(parent, "checkout");
  await mkdir(source);
  const plan = ["a", "b"].map(id => group(id, { changes: ["result"], outputs: [] }));
  let incomplete = true;
  control.schedule = async jobs => {
    for (const [i, job] of jobs.entries()) {
      assert.equal(job.cwd, "/workspace");
      assert.deepEqual(job.workspaceChanges, ["result"]);
      const contents = plan[i].id;
      const directory = exports.get(job.mounts[0].export).directory;
      const after = { kind: "file", mode: 420, size: 1, sha256: digest(contents) };
      await writeFile(join(directory, ".fabric-changes.json"), JSON.stringify([{ path: "result", before: null, after }]));
      if (!incomplete || !i) await writeFile(join(directory, ".fabric-changes.bin"), contents);
    }
    return [done(1, beta), done(0, alpha)];
  };
  const failed = await run(plan, t.signal, source);
  assert.equal(failed.code, 1);
  assert.match(failed.result.groups[1].error, /Missing output/);
  await assert.rejects(readdir(out), { code: "ENOENT" });
  incomplete = false;
  const { code, result } = await run(plan, t.signal, source);
  assert.equal(code, 0, JSON.stringify(result));
  assert.equal(result.workspaceSha256, "3".repeat(64));
  assert.deepEqual(result.groups.map(g => g.changeCount), [1, 1]);
  for (const { id } of plan) assert.equal(await readFile(join(out, id, ".fabric-changes.bin"), "utf8"), id);
  assert.deepEqual(await readdir(source), []);
  assert.equal(exports.size, 0);
});

test("a plan can restrict unpinned work and its exports to one provider", async t => {
  const { run } = await fixture(t);
  const jobs = [group("first", { outputs: [] }), group("second", { outputs: [] })];
  await assert.rejects(run(jobs, t.signal, undefined, ["alpha", alpha.id]), UsageError);
  await assert.rejects(run([group("third", { provider: "beta" })], t.signal, undefined, ["alpha"]), UsageError);
  control.schedule = async (requests, options) => {
    assert.deepEqual(options.providers, new Set([alpha.id]));
    const [first, second] = requests.map(request => request.mounts[0].export);
    assert.deepEqual(exports.get(first).allow, [alpha.id]);
    const finished = done(0, alpha);
    const withdrawn = Promise.withResolvers();
    calls.onWithdraw = mount => withdrawn.resolve(mount.name);
    options.onSettled(finished);
    assert.equal(await withdrawn.promise, first);
    assert.equal(exports.has(second), true);
    return [finished, done(1, alpha)];
  };
  const { result } = await run(jobs, t.signal, undefined, ["alpha"]);
  assert.equal(result.published, true);
  assert.deepEqual(result.groups.map(group => group.id), ["first", "second"]);
});
