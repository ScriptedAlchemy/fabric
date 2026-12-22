import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { history, readHistory, submitTokenVariable } from "../src/jobs.ts";
import type { JobContext, SubmitReport } from "../src/jobs.ts";
import { jobRecordReader } from "../src/job-record.ts";
import { jobHighlights } from "../src/job-summary.ts";
import { parseRunArgs } from "../src/run.ts";
import { projectDirectory } from "../src/project.ts";

const spec = { program: "echo", placement: "local", reason: "pinned", workload: "abc" };

function readJobRecords(bytes: Uint8Array) {
  const reader = jobRecordReader();
  const records = reader.push(bytes);
  reader.end();
  return {
    registered: records.find(record => record.type === "registered"),
    settled: records.find(record => record.type === "settled"),
  };
}

test("project commands forward program flags and require explicit access before a leading separator", () => {
  const run = parseRunArgs(["--on", "peer", "npm", "test", "--", "--local", "-h"]);
  assert.ok(!run.help);
  assert.equal(run.target, "peer");
  assert.equal(run.preset, "fleet");
  assert.equal(run.request.cwd, "/workspace");
  assert.deepEqual(run.request.command, ["npm", "test", "--", "--local", "-h"]);
  assert.throws(() => parseRunArgs(["--", "npm", "test"]), /--project .*--no-project/);
  const explicit = parseRunArgs(["--no-project", "--", "npm", "test"]);
  assert.ok(!explicit.help);
  assert.equal(explicit.image, undefined);
  assert.equal(explicit.project, undefined);
  assert.deepEqual(explicit.localMounts, []);
  assert.throws(() => parseRunArgs(["--auto", "--on", "peer", "echo"]), /Choose one/);
  assert.throws(() => parseRunArgs(["--distributed", "--on", "peer", "echo"]), /Choose one/);
  assert.throws(() => parseRunArgs(["--project", ".", "--mount", "./foo:/workspace", "echo"]), /already occupies/);
  for (const flags of [["--local"], ["--preset", "local"], ["--on", "peer"], ["--distributed"], ["--image", "test:tools"]]) {
    const requested = parseRunArgs([...flags, "--network", "direct", "true"]);
    assert.ok(!requested.help);
    assert.equal(requested.request.network, "direct");
  }
  assert.throws(() => parseRunArgs(["--network", "unknown", "npm", "test"]), /isolated or direct/);
  assert.throws(() => parseRunArgs(["--auto", "--network", "direct", "true"]), /explicit placement/);
  const portable = parseRunArgs(["--preset", "portable", "--network", "direct", "--project", ".", "./tools/node"]);
  assert.ok(!portable.help);
  assert.equal(portable.image, undefined);
  assert.equal(portable.network, "direct");
});

test("a symlink to home or the parent of future state cannot turn either into a project", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-alias-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = join(root, "user"), alias = join(root, "alias"), project = join(user, "project");
  await mkdir(project, { recursive: true });
  await symlink(user, alias);
  const preview = (cwd: string, state: string) => spawnSync(process.execPath, [mainModule, "run", "--dry-run", "true"],
    { cwd, encoding: "utf8", env: { ...process.env, HOME: alias, FABRIC_HOME: state } });
  assert.match(preview(user, join(root, "state")).stderr, /contain your home/);
  assert.match(preview(project, join(alias, "project", "new", "state")).stderr, /separate from Fabric state/);
  assert.equal(preview(project, join(root, "state")).status, 0);
  assert.deepEqual(await readdir(project), []);
});

test("readers recognize an abandoned job even when another process holds its PID", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-reused-pid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), alias = join(root, "alias");
  using store = await history(home);
  await symlink(home, alias);
  using db = new DatabaseSync(join(home, "jobs.sqlite"));
  await store.track(spec, t.signal, async job => {
    const row = db.prepare("SELECT json_extract(details, '$.ownerStart') AS start FROM jobs").get();
    if (!row?.start) { t.skip("requires a readable process start time"); return 0; }
    using reader = await readHistory(alias);
    assert.ok(reader);
    assert.equal(reader.find(job.id).state, "starting");
    db.exec("UPDATE jobs SET details=json_set(details, '$.ownerStart', 'earlier process')");
    assert.equal(reader.find(job.id).state, "unknown");
    assert.throws(() => store.cancel(job.id), /already ended/);
    assert.match(store.find(job.id).problem!, /side effects/);
    job.exited(0);
    return 0;
  });
});

test("an attachment cannot claim to cancel the persistent shell", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-terminal-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  let id = "";
  await store.track({ ...spec, terminal: "work" }, t.signal, async job => {
    id = job.id;
    assert.throws(() => store.cancel(id), /fabric env stop work/);
    job.update({ state: "detached" });
    return 0;
  });
  assert.equal(store.find(id).state, "detached");
  assert.equal(store.find(id).exitCode, undefined);
});

test("a second CLI can inspect, read binary output and cancel only its selected live job", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(projectDirectory(home, home), /separate/);
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [mainModule, ...args], { env: { ...process.env, FABRIC_HOME: home } });
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout;
  };
  using db = await history(home);
  const bytes = Buffer.from([0, 255, 42]);
  const controller = new AbortController();
  await assert.rejects(db.track(spec, controller.signal, async job => {
    const prefix = job.id.slice(0, 10);
    job.output(bytes);
    job.update({ state: "running" });
    assert.deepEqual(cli("logs", prefix), bytes);
    const log = JSON.parse(cli("logs", prefix, "--json").toString());
    assert.equal(log.encoding, "base64");
    assert.deepEqual(Buffer.from(log.output, log.encoding), bytes);
    assert.match(cli("top").toString(), /showing active jobs/);
    assert.equal(JSON.parse(cli("top", "--json").toString())[0].state, "running");
    assert.match(cli("explain", prefix).toString(), /pinned/);
    assert.deepEqual(db.prune(Date.now(), 0), []);
    cli("cancel", prefix);
    return new Promise<number>((_, reject) => {
      const keepAlive = setInterval(() => {}, 1000);
      job.signal.addEventListener("abort", () => { clearInterval(keepAlive); reject(job.signal.reason); });
    });
  }), /Cancelled/);
  assert.equal(controller.signal.aborted, false);
  const [job] = db.list();
  assert.equal(job!.state, "cancelled");
  assert.throws(() => db.cancel(job!.id), /already ended/);
  assert.equal(JSON.parse(cli("inspect", job!.id).toString()).state, "cancelled");
  assert.equal(db.prune(Date.now(), 0, true).length, 1);
  assert.deepEqual(db.logs(job!.id), bytes);
  db.prune(Date.now(), 0);
  assert.deepEqual(db.list(), []);
});

test("logs and explain resolve positional last to the newest job without changing ID lookup", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-last-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [mainModule, ...args], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: home },
  });
  using db = await history(home);
  let older!: string;
  let newer!: string;
  await db.track({ ...spec, reason: "older job" }, t.signal, async job => {
    older = job.id;
    job.output(Buffer.from("older output"));
    job.exited(0);
    return 0;
  });
  await db.track({ ...spec, reason: "newer job" }, t.signal, async job => {
    newer = job.id;
    job.output(Buffer.from("newer output"));
    job.exited(0);
    return 0;
  });
  assert.notEqual(older, newer);
  assert.equal(cli("logs", "last").stdout, "newer output");
  assert.match(cli("explain", "last").stdout, /newer job/);
  assert.doesNotMatch(cli("explain", "last").stdout, /older job/);
  assert.equal(cli("logs", "last", "--json").status, 0);
  assert.equal(JSON.parse(cli("logs", "last", "--json").stdout).output, "newer output");
  using sql = new DatabaseSync(join(home, "jobs.sqlite"));
  sql.exec("UPDATE jobs SET started=1");
  assert.equal(cli("logs", "last").stdout, "newer output");
  sql.exec(`UPDATE jobs SET id='aaaa-older' WHERE id='${older}'`);
  sql.exec(`UPDATE jobs SET id='aaaa-newer' WHERE id='${newer}'`);
  const ambiguous = cli("logs", "aaaa");
  assert.equal(ambiguous.status, 2);
  assert.match(ambiguous.stderr, /Ambiguous job ID/);
  const missing = cli("explain", "missing");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /No matching job/);
  const cancel = cli("cancel", "last");
  assert.equal(cancel.status, 2);
  assert.match(cancel.stderr, /No matching job/);
  const inspect = cli("inspect", "last");
  assert.equal(inspect.status, 2);
  assert.match(inspect.stderr, /No matching job/);
  const empty = await mkdtemp(join(tmpdir(), "fabric-last-empty-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const absent = spawnSync(process.execPath, [mainModule, "logs", "last"], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: join(empty, "missing") },
  });
  assert.equal(absent.status, 2);
  assert.match(absent.stderr, /No matching job/);
});

test("wait reports failed cleanup even when the guest confirmed exit zero", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-cleanup-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  await assert.rejects(db.track(spec, t.signal, async job => {
    job.exited(0);
    throw new Error("Export withdrawal failed");
  }), /withdrawal failed/);
  const [job] = db.list();
  assert.equal(job!.state, "failed");
  assert.equal(job!.exitCode, 0);
  const waited = spawnSync(process.execPath, [mainModule, "wait", job!.id], {
    env: { ...process.env, FABRIC_HOME: home }, encoding: "utf8",
  });
  assert.equal(waited.status, 125);
  assert.match(waited.stderr, /Export withdrawal failed/);
});

test("failed jobs retain their code and announce clipped logs without changing the delivered bytes", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-log-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  const code = await db.track(spec, new AbortController().signal, async job => {
    job.output(Buffer.alloc(1024 * 1024, 65));
    job.output(Buffer.of(66));
    job.exited(7);
    return 7;
  });
  assert.equal(code, 7);
  const [job] = db.list();
  assert.equal(job!.state, "failed");
  assert.equal(job!.exitCode, 7);
  assert.equal(job!.clipped, true);
  assert.equal(db.logs(job!.id).length, 1024 * 1024);
});

test("a live log follower sees the full retained prefix as soon as clipping is reported", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-clipped-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using writer = await history(home);
  using reader = await readHistory(home);
  assert.ok(reader);
  const limit = 1024 * 1024;
  await writer.track(spec, t.signal, async job => {
    job.output(Buffer.alloc(limit - 3, 65));
    job.output(Buffer.of(0, 255, 42, 67));
    assert.equal(reader.find(job.id).clipped, true);
    assert.deepEqual(reader.logs(job.id, limit - 3), Buffer.of(0, 255, 42));
    job.exited(0);
    return 0;
  });
});

test("a missing provider refuses the run without recording a guest exit", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-preflight-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [mainModule, ...args], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: home },
  });
  const run = spawnSync(process.execPath, [mainModule, "run", "--record-fd", "3", "--on", "missing", "--no-project", "true"], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: home }, stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  assert.equal(run.status, 1, run.stderr);
  const { registered, settled } = readJobRecords(Buffer.from(run.output[3]!));
  const id = registered?.id;
  assert.ok(id, run.stderr);
  assert.deepEqual(settled, { type: "settled", id, state: "refused", clipped: { stdout: false, stderr: false } });
  const inspect = cli("inspect", id);
  assert.equal(inspect.status, 0, inspect.stderr);
  const job = JSON.parse(inspect.stdout);
  assert.match(job.problem, /No running Fabric provider/);
  assert.equal(job.exitCode, undefined);
  assert.equal(job.state, "refused");
  const explain = cli("explain", id);
  assert.equal(explain.status, 0, explain.stderr);
  assert.match(explain.stdout, /No running Fabric provider/);
  assert.doesNotMatch(explain.stdout, /Exit \d/);
});

test("a nonzero CLI status cannot supply a missing guest exit code", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-unknown-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  for (const [progress, state] of [["starting", "refused"], ["running", "unknown"], ["lost", "lost"],
    ["queued", "queued"], ["refused", "refused"], ["killed", "killed"]] as const) {
    let id!: string;
    const status = await store.track(spec, t.signal, async job => {
      id = job.id;
      job.update({ state: progress, problem: "Command status unavailable." });
      return 1;
    });
    assert.equal(status, 1);
    const job = store.find(id);
    assert.equal(job.state, state);
    assert.equal(job.exitCode, undefined);
    if (state === "unknown" || state === "lost") assert.match(job.problem!, /Check for side effects before retrying/);
  }
});

test("a failed cancellation poll leaves a running job unknown in history and its settlement", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-poll-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  using db = new DatabaseSync(join(home, "jobs.sqlite"));
  t.mock.timers.enable({ apis: ["setInterval"] });
  const parent = new AbortController();
  const file = join(home, "records");
  const fd = openSync(file, "w");
  try {
    await assert.rejects(store.track(spec, parent.signal, async job => {
      job.update({ state: "running" });
      db.exec("ALTER TABLE jobs RENAME COLUMN cancelled TO unavailable");
      t.mock.timers.tick(200);
      db.exec("ALTER TABLE jobs RENAME COLUMN unavailable TO cancelled");
      parent.abort(130);
      job.signal.throwIfAborted();
      return 1;
    }, fd), /no such column: cancelled/);
  } finally { closeSync(fd); }
  const { registered, settled } = readJobRecords(readFileSync(file));
  const job = store.find(registered!.id);
  assert.equal(job.state, "unknown");
  assert.match(job.problem!, /no such column: cancelled.*Check for side effects before retrying/);
  assert.equal(job.exitCode, undefined);
  assert.deepEqual(settled, { type: "settled", id: job.id, state: "unknown", clipped: { stdout: false, stderr: false } });
});

test("a busy periodic log write preserves buffered output and still checks for cancellation", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-busy-log-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  using writer = new DatabaseSync(join(home, "jobs.sqlite"));
  t.mock.timers.enable({ apis: ["setInterval"] });
  const block = Buffer.alloc(64 * 1024, 0xff);
  for (const cancel of [false, true]) {
    await store.track(spec, t.signal, async job => {
      job.update({ state: "running" });
      job.output(Buffer.from("first"));
      job.output(Buffer.from(" buffered"));
      if (cancel) store.cancel(job.id);
      writer.exec("BEGIN IMMEDIATE");
      try {
        t.mock.timers.tick(200);
        assert.equal(job.signal.aborted, cancel);
        if (!cancel) job.output(block);
        assert.equal(store.logs(job.id).toString(), "first");
      } finally {
        writer.exec("ROLLBACK");
      }
      if (cancel) return 1;
      job.output(Buffer.from(" last"));
      t.mock.timers.tick(200);
      assert.deepEqual(store.logs(job.id), Buffer.concat([Buffer.from("first buffered"), block, Buffer.from(" last")]));
      job.exited(0);
      return 0;
    });
    const job = store.newest()!;
    assert.equal(job.state, cancel ? "cancelled" : "succeeded");
    if (cancel) assert.equal(store.logs(job.id).toString(), "first buffered");
  }
});

test("a job goes on while another process holds the whole history and stores what it missed afterwards", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-held-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  using other = new DatabaseSync(join(home, "jobs.sqlite"));
  t.mock.timers.enable({ apis: ["setInterval"] });
  let id = "";
  const status = await store.track(spec, t.signal, async job => {
    id = job.id;
    // An exclusive lock refuses readers too, so even the check for a cancellation fails.
    other.exec("BEGIN EXCLUSIVE");
    const cpu = process.cpuUsage(), began = performance.now();
    job.output(Buffer.from("first"));
    job.update({ state: "running", problem: "noted while the history was held" });
    t.mock.timers.tick(1000);
    job.output(Buffer.alloc(100 * 1024, 0x61));
    t.diagnostic(`${Math.round(performance.now() - began)} ms, ${process.cpuUsage(cpu).user / 1000} ms CPU while the history was held`);
    assert.equal(job.signal.aborted, false);
    other.exec("ROLLBACK");
    t.mock.timers.tick(200);
    const stored = store.find(id);
    assert.deepEqual([stored.state, stored.problem], ["running", "noted while the history was held"]);
    assert.equal(store.logs(id).length, 5 + 100 * 1024);
    job.exited(0);
    return 0;
  });
  assert.equal(status, 0);
  assert.equal(store.find(id).state, "succeeded");
});

test("a job starts while another process holds the history, and its caller gets the ID once it is recorded", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-held-start-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setInterval"] });
  const file = join(home, "records");
  for (const release of ["during", "after"]) {
    // The first round also has no table yet, as when several commands start in a new home.
    using other = new DatabaseSync(join(home, "jobs.sqlite"));
    other.exec("BEGIN EXCLUSIVE");
    using store = await history(home);
    const fd = openSync(file, "w");
    let id = "";
    try {
      const status = await store.track(spec, t.signal, async job => {
        id = job.id;
        job.update({ state: "running" });
        job.output(Buffer.from("early"));
        t.mock.timers.tick(1000);
        assert.equal(job.signal.aborted, false);
        assert.equal(readFileSync(file, "utf8"), "", "an ID that nothing can look up");
        other.exec("ROLLBACK");
        if (release === "during") {
          t.mock.timers.tick(200);
          assert.equal(readJobRecords(readFileSync(file)).registered!.id, id);
          assert.equal(store.find(id).state, "running");
          assert.equal(store.logs(id).toString(), "early");
        }
        job.exited(0);
        return 0;
      }, fd);
      assert.equal(status, 0);
    } finally { closeSync(fd); }
    const { registered, settled } = readJobRecords(readFileSync(file));
    assert.deepEqual([registered!.id, settled!.state], [id, "succeeded"]);
    assert.deepEqual([store.find(id).state, store.logs(id).toString()], ["succeeded", "early"]);
  }
});

for (const held of ["before the first record", "after the first record"]) {
  test(`a job whose history is held from ${held} keeps its exit code, and a signal ends the wait`, async t => {
    const home = await mkdtemp(join(tmpdir(), "fabric-stuck-history-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    using other = new DatabaseSync(join(home, "jobs.sqlite"));
    if (held.startsWith("before")) other.exec("BEGIN EXCLUSIVE");
    using store = await history(home);
    const parent = new AbortController();
    const file = join(home, "records");
    const fd = openSync(file, "w");
    const stderr = t.mock.method(process.stderr, "write", () => true);
    const { send, connected } = process;
    const reports: SubmitReport[] = [];
    Object.assign(process, { connected: true, send(report: SubmitReport) { reports.push(report); return true; } });
    process.env[submitTokenVariable] = "token";
    let context: JobContext | undefined;
    try {
      const status = await store.track(spec, parent.signal, async job => {
        context = job;
        if (held.startsWith("after")) other.exec("BEGIN EXCLUSIVE");
        job.exited(3);
        // The loop has to yield for this to run before the wait is over.
        setTimeout(() => parent.abort(130), 100);
        return 3;
      }, fd);
      assert.equal(status, 3);
      assert.equal(parent.signal.aborted, true);
    } finally {
      closeSync(fd);
      stderr.mock.restore();
      Object.assign(process, { send, connected });
      delete process.env[submitTokenVariable];
    }
    const { id } = context!;
    assert.deepEqual(reports, held.startsWith("after") ? [{ type: "fabric-submit-registered", id, token: "token" }]
      : [{ type: "fabric-submit-delayed", id, token: "token" }, { type: "fabric-submit-unrecorded", id, outcome: "ran and exited 3", token: "token" }]);
    assert.match(String(stderr.mock.calls[0]?.arguments[0]), new RegExp(`${context!.id} ended, but its history record is incomplete or missing.*busy`));
    assert.deepEqual([context!.job.state, context!.job.exitCode], ["failed", 3]);
    const { registered, settled } = readJobRecords(readFileSync(file));
    assert.equal(registered!.id, context!.id);
    assert.deepEqual([settled!.id, settled!.state, settled!.exitCode], [context!.id, "failed", 3]);
    if (held.startsWith("before")) assert.equal(store.earlier(), undefined);
  });
}

test("a job that ends before its first record is stored whole or not at all", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-late-record-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  using other = new DatabaseSync(join(home, "jobs.sqlite"));
  other.exec("CREATE TRIGGER refuse_end BEFORE UPDATE OF finished ON jobs BEGIN SELECT RAISE(ABORT, 'no end'); END");
  other.exec("BEGIN IMMEDIATE");
  const stderr = t.mock.method(process.stderr, "write", () => true);
  try {
    assert.equal(await store.track(spec, t.signal, async job => {
      other.exec("ROLLBACK");
      job.exited(0);
      return 0;
    }), 0);
  } finally { stderr.mock.restore(); }
  assert.match(String(stderr.mock.calls[0]?.arguments[0]), /no end/);
  assert.deepEqual(store.list(), []);
});

test("an unrecorded job is not checked for a cancellation", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-new-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setInterval"] });
  using other = new DatabaseSync(join(home, "jobs.sqlite"));
  other.exec("BEGIN EXCLUSIVE");
  using store = await history(home);
  // The holder lets go between the timer's save and its cancellation check, before any table exists.
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    try { exec.call(this, sql); }
    catch (error) {
      if (sql.startsWith("CREATE TABLE") && other.isTransaction) exec.call(other, "ROLLBACK");
      throw error;
    }
  });
  assert.equal(await store.track(spec, t.signal, async job => {
    if (!other.isTransaction) exec.call(other, "BEGIN EXCLUSIVE");
    t.mock.timers.tick(200);
    assert.equal(other.isTransaction, false);
    assert.equal(job.signal.aborted, false, String(job.signal.reason));
    job.exited(0);
    return 0;
  }), 0);
});

test("a failed log flush fails the job even if the guest returns a confirmed zero", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-flush-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  using db = new DatabaseSync(join(home, "jobs.sqlite"));
  t.mock.timers.enable({ apis: ["setInterval"] });
  await assert.rejects(store.track(spec, t.signal, async job => {
    job.output(Buffer.from("first"));
    job.output(Buffer.from(" buffered"));
    db.exec("CREATE TRIGGER fail_flush BEFORE UPDATE OF output ON jobs BEGIN SELECT RAISE(ABORT, 'flush failed'); END");
    t.mock.timers.tick(200);
    db.exec("DROP TRIGGER fail_flush");
    job.exited(0);
    return 0;
  }), /flush failed/);
  const job = store.newest()!;
  assert.equal(job.state, "failed");
  assert.equal(job.exitCode, 0);
  assert.equal(job.problem, "flush failed");
  assert.equal(store.logs(job.id).toString(), "first buffered");
});

test("a later poll failure cannot replace an explicit cancellation", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-cancel-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  using db = new DatabaseSync(join(home, "jobs.sqlite"));
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const caller of [true, false]) {
    const parent = new AbortController();
    await store.track(spec, parent.signal, async job => {
      if (caller) parent.abort(130);
      else store.cancel(job.id);
      t.mock.timers.tick(200);
      db.exec("ALTER TABLE jobs RENAME COLUMN cancelled TO unavailable");
      t.mock.timers.tick(200);
      db.exec("ALTER TABLE jobs RENAME COLUMN unavailable TO cancelled");
      return 1;
    });
    const job = store.newest()!;
    assert.equal(job.state, "cancelled");
    assert.equal(job.exitCode, undefined);
    if (caller) assert.equal(job.problem, "Cancelled by SIGINT.");
  }
});

test("pruning clears expired log contents and compacts large idle histories", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-history-prune-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  const file = join(home, "jobs.sqlite");
  const log = Buffer.alloc(1024 * 1024, "private expired output");
  const write = () => db.track(spec, t.signal, async job => { job.output(log); job.exited(0); return 0; });
  await write();
  const marker = log.subarray(0, 64);
  assert.ok((await readFile(file)).includes(marker));
  db.prune(Date.now(), 0);
  assert.ok(!(await readFile(file)).includes(marker));
  for (let i = 0; i < 6; i++) await write();
  const before = await stat(file);
  await db.track(spec, t.signal, async job => {
    job.output(Buffer.from("live"));
    assert.equal(db.prune(Date.now(), 0, true).length, 6);
    assert.equal(db.list().length, 7);
    assert.equal(db.prune(Date.now(), 0).length, 6);
    assert.equal(db.logs(job.id).toString(), "live");
    assert.ok((await stat(file)).size >= before.size);
    job.exited(0);
    return 0;
  });
  db.prune(0, 99);
  assert.ok((await stat(file)).size < before.size);
  assert.equal(db.logs(db.list()[0]!.id).toString(), "live");
});

test("a follower can finish at exactly 1 MiB while the job is still running", { timeout: 30_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-log-limit-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  await db.track(spec, t.signal, async job => {
    const expected = Buffer.alloc(1024 * 1024, 42);
    job.output(expected);
    const child = spawn(process.execPath, [mainModule, "logs", job.id, "--follow"],
      { env: { ...process.env, FABRIC_HOME: home }, signal: t.signal });
    const seen: Buffer[] = [], errors: Buffer[] = [];
    child.stdout.on("data", bytes => seen.push(bytes));
    child.stderr.on("data", bytes => errors.push(bytes));
    const [code] = await once(child, "close");
    assert.equal(code, 0, Buffer.concat(errors).toString());
    assert.deepEqual(Buffer.concat(seen), expected);
    assert.equal(Buffer.concat(errors).length, 0);
    assert.equal(db.find(job.id).finished, undefined);
    job.exited(0);
    return 0;
  });
});

test("human explain reports per-host successful process counts when recorded and preserves JSON", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-explain-processes-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  let id!: string;
  await db.track(spec, t.signal, async job => {
    id = job.id;
    job.update({ resources: [
      { provider: "alpha", processes: 3, successfulProcesses: 2, cpuMs: 12 },
      { provider: "beta", processes: 1 },
    ] });
    job.exited(0);
    return 0;
  });
  const cli = (...args: string[]) => spawnSync(process.execPath, [mainModule, ...args], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: home },
  });
  const human = cli("explain", id);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /echo on .*Job exit 0\./s);
  assert.match(human.stdout, /alpha · 2 of 3 processes succeeded/);
  assert.match(human.stdout, /beta · 1 process/);
  assert.doesNotMatch(human.stdout, /successful process/);
  const json = JSON.parse(cli("explain", id, "--json").stdout);
  assert.equal(json.resources[0].successfulProcesses, 2);
  assert.equal(json.resources[0].processes, 3);
});

test("job highlights surface guest filesystem payload totals when present", () => {
  const digest = "a".repeat(64);
  const common = { job: "job-123", provider: { id: `SHA256:${"b".repeat(64)}`, name: "provider-a" },
    timings: { queuedMs: 2, bootMs: 10, execMs: 50, stopMs: 1 }, transfers: [], decided: { provider: "first-fit", backend: "provider-rule" } };
  const guestReceipt = { ...common, kind: "guest", backend: { kind: "wasm", cost: "emulated", wasmKernel: digest, jit: true },
    placement: { onlineCpus: 2, cpuList: "0-1", memoryMiB: 2048 } };
  const guest = { ...spec, id: "guest", state: "succeeded", started: 0, finished: 1,
    receipt: { ...guestReceipt, filesystem: { readBytes: 2048, writeBytes: 512 } } };
  assert.deepEqual(jobHighlights(guest), ["Filesystem: 2048 bytes read · 512 bytes written"]);
  assert.deepEqual(jobHighlights({ ...guest, receipt: guestReceipt }), []);
  assert.deepEqual(jobHighlights({ ...guest, receipt: { ...guestReceipt, filesystem: { readBytes: 0, writeBytes: 0 } } }),
    ["Filesystem: 0 bytes read · 0 bytes written"]);
  assert.deepEqual(jobHighlights({ ...guest, receipt: { ...guestReceipt, kind: "process", filesystem: { readBytes: 1, writeBytes: 2 } } }), []);
});

test("the dashboard serves only its own authenticated page and reads job output on demand", async t => {
  const { serveDashboard } = await import("../src/dashboard.ts");
  const { openControl } = await import("../src/exposes/control.ts");
  const home = await mkdtemp(join(tmpdir(), "fabric-ui-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  const output = Buffer.concat([Buffer.from("sensitive output"), Buffer.of(0, 255, 42)]);
  await db.track(spec, t.signal, async job => {
    job.output(output);
    job.exited(7);
    return 7;
  });
  await using server = await serveDashboard(openControl({ home }));
  const { origin, hash } = server.url;
  const headers = { origin, authorization: "Bearer " + hash.slice(1) };
  const page = await fetch(origin);
  const html = await page.text();
  assert.ok(!html.includes(hash.slice(1)) && !html.includes("sensitive output"));
  assert.equal((await fetch(origin + "/jobs", { method: "POST" })).status, 401);
  assert.equal((await fetch(origin + "/jobs", { method: "POST", headers: { ...headers, origin: "https://other.example" } })).status, 403);
  const read = (path: string) => fetch(origin + path, { method: "POST", headers }).then(reply => reply.json());
  const [job] = await read("/jobs");
  assert.equal(job.exitCode, 7);
  const log = await fetch(origin + "/logs/" + job.id, { method: "POST", headers });
  assert.equal(log.headers.get("content-type"), "application/octet-stream");
  assert.deepEqual(Buffer.from(await log.arrayBuffer()), output);
  assert.equal((await read("/machines")).name, null);
  assert.equal((await read("/storage")).usage[0].owner, "history");
});

test("preview explains project mounts and defaults without running code or creating state", async t => {
  const project = await mkdtemp(join(tmpdir(), "fabric-plan-"));
  const root = await mkdtemp(join(tmpdir(), "fabric-plan-state-"));
  t.after(() => Promise.all([project, root].map(path => rm(path, { recursive: true, force: true }))));
  const plan = spawnSync(process.execPath, [mainModule, "run", "--dry-run", "--json", "--auto",
    "--env", "KEY=private-value", "npm", "test", "--secret"], {
    cwd: project, encoding: "utf8", env: { ...process.env, FABRIC_HOME: join(root, "absent") },
  });
  assert.equal(plan.status, 0, plan.stderr);
  assert.doesNotMatch(plan.stdout, /private-value|secret/);
  const { mode, files, reason, network, filesystem } = JSON.parse(plan.stdout);
  assert.deepEqual([mode, network, filesystem], ["local", "isolated", "node:24-bookworm"]);
  assert.match(reason, /baseline/);
  assert.equal(files[0].at, "/workspace");
  assert.equal(files[0].mode, "rw");
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(await readdir(project), []);
});

test("follow emits each binary chunk once and stops when the job finishes", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-follow-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  const seen: Buffer[] = [];
  const first = Buffer.of(255, 0, 1);
  const last = Buffer.of(2, 0, 3);
  const follower = Promise.withResolvers<void>();
  await db.track(spec, t.signal, async job => {
    job.output(first);
    const child = spawn(process.execPath, [mainModule, "logs", job.id.slice(0, 12), "-f"],
      { env: { ...process.env, FABRIC_HOME: home }, signal: t.signal });
    const closed = once(child, "close").then(([code]) => assert.equal(code, 0));
    follower.resolve(closed);
    child.stdout.on("data", chunk => seen.push(chunk));
    await Promise.race([once(child.stdout, "data"), closed]);
    job.output(last);
    job.exited(0);
    return 0;
  });
  await follower.promise;
  assert.deepEqual(Buffer.concat(seen), Buffer.concat([first, last]));
});

test("a tracked job registers before it runs and settles with its confirmed exit and output loss", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-records-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  const receipt = (undelivered?: { stdout: number; stderr: number }) => ({
    kind: "guest", job: "job-123", provider: { id: `SHA256:${"b".repeat(64)}`, name: "peer" },
    backend: { kind: "wasm", cost: "emulated", wasmKernel: "a".repeat(64), jit: true }, placement: { onlineCpus: 2, cpuList: "0-1", memoryMiB: 2048 },
    timings: { queuedMs: 2, bootMs: 10, execMs: 50, stopMs: 1 }, transfers: [], decided: { provider: "first-fit", backend: "provider-rule" },
    ...(undelivered && { undelivered }),
  });
  async function records(execute: (job: Parameters<Parameters<typeof store.track>[2]>[0], file: string) => Promise<number>) {
    const file = join(home, randomUUID());
    const fd = openSync(file, "w+");
    try {
      await store.track(spec, t.signal, job => execute(job, file), fd).catch(() => {});
      return readJobRecords(readFileSync(file));
    } finally { closeSync(fd); }
  }
  const settled = async (execute: Parameters<typeof records>[0]) => (await records(execute)).settled;

  const seen = await records(async (job, file) => {
    assert.deepEqual(readJobRecords(readFileSync(file)).registered, { type: "registered", id: job.id });
    job.output(Buffer.alloc(1024 * 1024 + 1));
    job.update({ receipt: receipt() });
    job.exited(3);
    return 3;
  });
  assert.deepEqual(seen.settled, { type: "settled", id: seen.registered!.id, state: "failed", provider: "peer", backend: "wasm",
    clipped: { stdout: false, stderr: false }, exitCode: 3 });
  assert.equal((await readHistory(home))!.find(seen.registered!.id).clipped, true);

  assert.deepEqual((await settled(async job => {
    job.update({ receipt: receipt({ stdout: 0, stderr: 9 }), truncated: { stdout: true, stderr: false } });
    job.exited(0);
    return 0;
  }))?.clipped, { stdout: true, stderr: true });

  const refused = await settled(async () => { throw new Error("no provider"); });
  assert.equal(refused?.state, "refused");
  assert.equal(refused && "exitCode" in refused, false);

  const lost = await settled(async job => {
    job.update({ state: "running" });
    return 1;
  });
  assert.equal(lost?.state, "unknown");
  assert.equal(lost && "exitCode" in lost, false);
});

test("--record-fd needs its own open writable descriptor", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-record-fd-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = (args: string[], stdio: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe"]) =>
    spawnSync(process.execPath, [mainModule, ...args, "--no-project", "true"], { encoding: "utf8", env: { ...process.env, FABRIC_HOME: home }, stdio });
  for (const [args, stdio, message] of [
    [["run", "--record-fd", "2"], undefined, /--record-fd needs an open descriptor of 3 or higher/],
    [["run", "--record-fd", "3x"], undefined, /--record-fd needs an open descriptor of 3 or higher/],
    [["run", "--record-fd", "900"], undefined, /Record descriptor 900 is not open/],
    [["run", "--report-fd", "3", "--record-fd", "3"], ["ignore", "pipe", "pipe", "pipe"], /--record-fd needs a descriptor other than the report/],
    [["submit", "--record-fd", "3"], ["ignore", "pipe", "pipe", "pipe"], /no terminal/],
  ] as const) {
    const result = run([...args], stdio && [...stdio]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
  assert.equal((await readHistory(home))?.list().length ?? 0, 0);
});
