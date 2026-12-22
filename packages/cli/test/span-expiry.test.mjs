import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { cleanSpanScratch, createSpanScratch, parseSpanScratchDays, releaseSpanScratch } from "../src/span-scratch.ts";
import { storageOverview } from "../src/storage.ts";
import { UsageError } from "../src/usage.ts";

const dayMs = 24 * 60 * 60 * 1000;

const makeHome = async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "span-expiry-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
};

const deadPid = async () => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
    try {
      process.kill(child.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return child.pid;
    }
  }
  throw new Error("Could not obtain a verified dead PID");
};

const livePid = t => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  return child.pid;
};

const makeCandidate = async (home, { pid, publicationId = randomUUID(), mtime, ageDays = 8, staging = join(home, "staging", "span") }) => {
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const directory = join(staging, `span-run-${publicationId}`);
  await mkdir(directory, { mode: 0o700 });
  const info = await lstat(directory, { bigint: true });
  const identity = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  const record = { identity, publicationId, pid };
  const owner = join(directory, "owner");
  await writeFile(owner, JSON.stringify(record), { mode: 0o600 });
  const ownerMtime = mtime ?? Date.now() - ageDays * dayMs;
  await utimes(owner, new Date(ownerMtime), new Date(ownerMtime));
  return { directory, owner, record, publicationId, identity, ownerMtime };
};

const startProvider = (home, t, { status = 200, body = { removed: true }, stall = false } = {}) => {
  const calls = [];
  const requests = [];
  const sockets = new Set();
  const server = createServer((req, res) => {
    const entry = { method: req.method, url: req.url, publication: req.headers["fabric-publication-id"] };
    calls.push(entry);
    if (stall) {
      requests.push(req);
      return;
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(join(home, "control.sock"));
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return { server, calls, requests };
};

test("a new independent span removes an old verified dead owner before creating its scratch", async t => {
  const home = await makeHome(t);
  const old = await makeCandidate(home, { pid: await deadPid(), ageDays: 8 });
  const staging = join(home, "staging", "span");
  let directoriesDuringWithdrawal;
  const provider = createServer(async (req, res) => {
    directoriesDuringWithdrawal = await readdir(staging);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ removed: true }));
  });
  provider.listen(join(home, "control.sock"));
  await once(provider, "listening");
  t.after(() => new Promise(resolve => provider.close(resolve)));

  t.mock.property(process, "env", { ...process.env, FABRIC_SCRATCH_DAYS: "7" });
  const created = await createSpanScratch(home);

  assert.deepEqual(directoriesDuringWithdrawal, [basename(old.directory)]);
  await assert.rejects(lstat(old.directory), { code: "ENOENT" });
  assert.ok((await lstat(created.scratch.directory)).isDirectory());
  const owner = JSON.parse(await readFile(join(created.scratch.directory, "owner"), "utf8"));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.publicationId, created.scratch.publicationId);
});

test("automatic expiry uses the owner mtime boundary and protects live owners", async t => {
  const home = await makeHome(t);
  const now = 1_800_000_000_000;
  const live = livePid(t);
  const dead = await deadPid();
  const boundary = await makeCandidate(home, { pid: dead, mtime: now - 7 * dayMs });
  const young = await makeCandidate(home, { pid: dead, mtime: now - (7 * dayMs - 1) });
  const active = await makeCandidate(home, { pid: live, mtime: now - 30 * dayMs });
  const provider = startProvider(home, t);

  const actions = await cleanSpanScratch(home, false, { automatic: { days: 7, now } });

  assert.deepEqual(actions, [{ path: boundary.directory, action: "removed" }]);
  assert.deepEqual(provider.calls.map(call => call.url), [`/exports/span-tmp-run-${boundary.publicationId}`]);
  await assert.rejects(lstat(boundary.directory), { code: "ENOENT" });
  assert.ok((await lstat(young.directory)).isDirectory());
  assert.ok((await lstat(active.directory)).isDirectory());
});

test("zero days gives verified dead owners no age grace but still protects live owners", async t => {
  const home = await makeHome(t);
  const now = Date.now();
  const live = livePid(t);
  const dead = await deadPid();
  const freshDead = await makeCandidate(home, { pid: dead, mtime: now });
  const freshLive = await makeCandidate(home, { pid: live, mtime: now });
  const provider = startProvider(home, t);

  const actions = await cleanSpanScratch(home, false, { automatic: { days: 0, now } });

  assert.deepEqual(actions, [{ path: freshDead.directory, action: "removed" }]);
  assert.equal(provider.calls.length, 1);
  await assert.rejects(lstat(freshDead.directory), { code: "ENOENT" });
  assert.ok((await lstat(freshLive.directory)).isDirectory());
});

test("automatic expiry keeps replaced, foreign, malformed and symlinked owners", async t => {
  const home = await makeHome(t);
  const dead = await deadPid();
  const now = 1_800_000_000_000;
  const replaced = await makeCandidate(home, { pid: dead, mtime: now - 30 * dayMs });
  const moved = join(home, "moved-replaced");
  await rename(replaced.directory, moved);
  await mkdir(replaced.directory, { mode: 0o700 });
  await writeFile(replaced.owner, await readFile(join(moved, "owner")), { mode: 0o600 });

  const foreign = await makeCandidate(home, { pid: dead, mtime: now - 30 * dayMs });
  await writeFile(foreign.owner, JSON.stringify({ ...foreign.record, publicationId: randomUUID() }), { mode: 0o600 });

  const malformed = await makeCandidate(home, { pid: dead, mtime: now - 30 * dayMs });
  await writeFile(malformed.owner, "{not-json", { mode: 0o600 });

  const linked = await makeCandidate(home, { pid: dead, mtime: now - 30 * dayMs });
  const target = join(home, "owner-target");
  await writeFile(target, JSON.stringify(linked.record), { mode: 0o600 });
  await rm(linked.owner);
  await symlink(target, linked.owner);

  const provider = startProvider(home, t);
  const actions = await cleanSpanScratch(home, false, { automatic: { days: 0, now } });

  assert.deepEqual(actions, []);
  assert.deepEqual(provider.calls, []);
  for (const directory of [replaced.directory, foreign.directory, malformed.directory, linked.directory]) {
    assert.ok((await lstat(directory)).isDirectory());
  }
  assert.ok((await lstat(moved)).isDirectory());
});

test("an unconfirmed withdrawal preserves scratch and still allows the new span", async t => {
  const home = await makeHome(t);
  const old = await makeCandidate(home, { pid: await deadPid(), ageDays: 8 });
  const provider = startProvider(home, t, { status: 503, body: { error: "withdrawal unavailable" } });

  t.mock.property(process, "env", { ...process.env, FABRIC_SCRATCH_DAYS: "0" });
  const created = await createSpanScratch(home);

  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0].url, `/exports/span-tmp-run-${old.publicationId}`);
  assert.ok((await lstat(old.directory)).isDirectory());
  assert.ok((await lstat(created.scratch.directory)).isDirectory());
});

test("the shared sweep signal cancels a stalled withdrawal and never removes without confirmation", async t => {
  const home = await makeHome(t);
  const dead = await deadPid();
  const first = await makeCandidate(home, { pid: dead, ageDays: 30 });
  const second = await makeCandidate(home, { pid: dead, ageDays: 30 });
  const provider = startProvider(home, t, { stall: true });

  const actions = await cleanSpanScratch(home, false, {
    automatic: { days: 0, now: Date.now(), timeoutMs: 1_000 },
  });

  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, "skipped");
  assert.match(actions[0].reason ?? "", /abort|timeout/i);
  assert.equal(provider.calls.length, 1);
  assert.ok((await lstat(first.directory)).isDirectory());
  assert.ok((await lstat(second.directory)).isDirectory());
});

test("named environment creation does not run the independent span sweep", async t => {
  const home = await makeHome(t);
  const old = await makeCandidate(home, { pid: await deadPid(), ageDays: 30 });
  const provider = startProvider(home, t);
  let recorded;
  const owner = { id: "environment-id", async record(scratch) { recorded = scratch; } };

  const created = await createSpanScratch(home, owner);

  assert.ok(recorded);
  assert.match(created.scratch.directory, /span-environmentid-/);
  assert.deepEqual(provider.calls, []);
  assert.ok((await lstat(old.directory)).isDirectory());
});

test("invalid FABRIC_SCRATCH_DAYS is rejected before scratch creation", async t => {
  assert.throws(() => parseSpanScratchDays("bad"), /FABRIC_SCRATCH_DAYS/);
  assert.throws(() => parseSpanScratchDays("-1"), /FABRIC_SCRATCH_DAYS/);
  assert.throws(() => parseSpanScratchDays("1.5"), /FABRIC_SCRATCH_DAYS/);
  assert.throws(() => parseSpanScratchDays(""), /FABRIC_SCRATCH_DAYS/);

  const home = await makeHome(t);
  t.mock.property(process, "env", { ...process.env, FABRIC_SCRATCH_DAYS: "bad" });
  await assert.rejects(createSpanScratch(home), /FABRIC_SCRATCH_DAYS/);
  await assert.rejects(lstat(join(home, "staging", "span")), { code: "ENOENT" });
});

test("a span-scratch link places new scratch on its volume and cleanup covers both locations", async t => {
  const home = await makeHome(t), volume = await makeHome(t);
  const dead = await deadPid();
  // Spans that started before the link stay where they are.
  const before = await makeCandidate(home, { pid: dead });
  const running = await createSpanScratch(home);
  await symlink(volume, join(home, "span-scratch"));
  const provider = startProvider(home, t);

  const { scratch } = await createSpanScratch(home);
  assert.equal(dirname(scratch.directory), volume, "the recorded path is the real one");
  await assert.rejects(lstat(before.directory), { code: "ENOENT" }, "a new span sweeps the location it no longer uses");
  await writeFile(join(scratch.directory, "pack"), Buffer.alloc(256 * 1024, 1));
  const row = (await storageOverview(home)).usage.find(({ name }) => name === "span-scratch");
  assert.equal(row.path, volume);
  assert.ok(row.bytes >= 256 * 1024, "storage reports what the link holds");

  await releaseSpanScratch(home, scratch);
  await releaseSpanScratch(home, running.scratch);
  await assert.rejects(lstat(scratch.directory), { code: "ENOENT" });
  await assert.rejects(lstat(running.scratch.directory), { code: "ENOENT" });

  const abandoned = await makeCandidate(home, { pid: dead, staging: volume });
  assert.deepEqual(await cleanSpanScratch(home, true), [{ path: abandoned.directory, action: "would remove" }]);
  assert.ok((await lstat(abandoned.directory)).isDirectory());
  assert.deepEqual(await cleanSpanScratch(home, false), [{ path: abandoned.directory, action: "removed" }]);
  await assert.rejects(lstat(abandoned.directory), { code: "ENOENT" });
  assert.ok(provider.calls.some(({ url }) => url === `/exports/span-tmp-run-${abandoned.publicationId}`));
});

test("cleanup follows a linked staging directory and lists a directory both locations name once", async t => {
  const home = await makeHome(t), volume = await makeHome(t);
  await mkdir(join(home, "staging"), { mode: 0o700 });
  await symlink(volume, join(home, "staging", "span"));
  await symlink(volume, join(home, "span-scratch"));
  const old = await makeCandidate(home, { pid: await deadPid(), staging: volume });
  startProvider(home, t);
  assert.deepEqual(await cleanSpanScratch(home, false), [{ path: old.directory, action: "removed" }]);
});

test("an unusable span-scratch location is refused without falling back to the home's disk", async t => {
  const home = await makeHome(t), volume = await makeHome(t);
  const placed = join(home, "span-scratch");
  const refused = async message => {
    await assert.rejects(createSpanScratch(home), error => error instanceof UsageError && message.test(error.message));
    await assert.rejects(lstat(join(home, "staging")), { code: "ENOENT" });
  };
  await symlink(join(volume, "unmounted"), placed);
  await refused(/links to a directory that is not there/);
  await assert.rejects(lstat(join(volume, "unmounted")), { code: "ENOENT" }, "the missing directory is not created");
  const [action] = await cleanSpanScratch(home, true);
  assert.equal(action.path, placed);
  assert.equal(action.action, "skipped");
  assert.match(action.reason, /Mount its volume/);
  await rm(placed);
  await writeFile(placed, "");
  await refused(/is not a directory/);
  await rm(placed);
  await symlink(volume, placed);
  await chmod(volume, 0o777);
  await refused(/writable only by you/);
});

test("release uses the original scratch after the placement link is retargeted", async t => {
  const home = await makeHome(t), original = await makeHome(t), next = await makeHome(t);
  const placed = join(home, "span-scratch");
  await symlink(original, placed);
  const { name, scratch } = await createSpanScratch(home);
  await rm(placed);
  await symlink(next, placed);
  const replacement = join(next, basename(scratch.directory));
  await mkdir(replacement, { mode: 0o700 });
  const provider = startProvider(home, t);

  await releaseSpanScratch(home, scratch);
  assert.deepEqual(provider.calls, [{ method: "DELETE", url: `/exports/${name}`, publication: scratch.publicationId }]);
  await assert.rejects(lstat(scratch.directory), { code: "ENOENT" });
  assert.ok((await lstat(replacement)).isDirectory());
});

test("release withdraws its export while the volume is missing and preserves its replacement", async t => {
  const home = await makeHome(t), volume = await makeHome(t);
  const parent = join(volume, "scratch");
  const offline = join(volume, "offline");
  await mkdir(parent, { mode: 0o700 });
  await symlink(parent, join(home, "span-scratch"));
  const { name, scratch } = await createSpanScratch(home);
  const provider = startProvider(home, t);
  await rename(parent, offline);

  await assert.rejects(releaseSpanScratch(home, scratch), { code: "ENOENT" });
  assert.deepEqual(provider.calls, [{ method: "DELETE", url: `/exports/${name}`, publication: scratch.publicationId }]);
  await mkdir(parent, { mode: 0o700 });
  await mkdir(scratch.directory, { mode: 0o700 });
  await assert.rejects(releaseSpanScratch(home, scratch), /scratch staging changed/);
  assert.ok((await lstat(scratch.directory)).isDirectory());
  await rm(parent, { recursive: true });
  await rename(offline, parent);
  await releaseSpanScratch(home, scratch);
  await assert.rejects(lstat(scratch.directory), { code: "ENOENT" });
});

test("cleanup does not inspect a writable scratch target", async t => {
  const home = await makeHome(t), volume = await makeHome(t);
  const placed = join(home, "span-scratch");
  await symlink(volume, placed);
  const old = await makeCandidate(home, { pid: await deadPid(), staging: volume });
  await chmod(volume, 0o777);
  const provider = startProvider(home, t);

  const [action] = await cleanSpanScratch(home, false);
  assert.equal(action.path, placed);
  assert.equal(action.action, "skipped");
  assert.match(action.reason, /writable only by you/);
  await assert.rejects(createSpanScratch(home), /writable only by you/);
  assert.ok((await lstat(old.directory)).isDirectory());
  assert.deepEqual(provider.calls, []);
});
