import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { history, readHistory } from "../src/jobs.ts";
import { parseRunArgs } from "../src/run.ts";
import { projectDirectory } from "../src/project.ts";

const spec = { program: "echo", placement: "local", reason: "pinned", workload: "abc" };

test("project shorthand forwards command flags, infers a runtime and preserves the explicit guest form", () => {
  const run = parseRunArgs(["--on", "peer", "npm", "test", "--", "--local", "-h"]);
  assert.ok(!run.help);
  assert.equal(run.target, "peer");
  assert.equal(run.preset, "fleet");
  assert.equal(run.request.cwd, "/workspace");
  assert.equal(run.image, "node:24-bookworm");
  assert.deepEqual(run.request.command, ["npm", "test", "--", "--local", "-h"]);
  const explicit = parseRunArgs(["--", "npm", "test"]);
  assert.ok(!explicit.help);
  assert.equal(explicit.image, undefined);
  assert.equal(explicit.project, undefined);
  assert.deepEqual(explicit.localMounts, []);
  assert.throws(() => parseRunArgs(["--distributed", "--on", "peer", "echo"]), /Choose one/);
  assert.throws(() => parseRunArgs(["--project", ".", "--mount", "./foo:/workspace", "echo"]), /already occupies/);
  for (const flags of [["--local"], ["--preset", "local"]]) {
    assert.throws(() => parseRunArgs([...flags, "--network", "direct", "true"]), /only in a portable guest/);
  }
  assert.throws(() => parseRunArgs(["--network", "direct", "npm", "test"]), /without the inferred node:24-bookworm/);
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
    return 0;
  });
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

test("failed jobs retain their code and announce clipped logs without changing the delivered bytes", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-log-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  const code = await db.track(spec, new AbortController().signal, async job => {
    job.output(Buffer.alloc(1024 * 1024, 65));
    job.output(Buffer.of(66));
    return 7;
  });
  assert.equal(code, 7);
  const [job] = db.list();
  assert.equal(job!.state, "failed");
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
    return 0;
  });
});

test("a nonzero CLI status cannot supply a missing guest exit code", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-unknown-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using store = await history(home);
  for (const state of ["unknown", "lost", "queued", "refused", "killed"]) {
    const status = await store.track(spec, t.signal, async job => {
      job.update({ state });
      return 1;
    });
    assert.equal(status, 1);
    const [job] = store.list();
    assert.equal(job!.state, state);
    assert.equal(job!.exitCode, undefined);
  }
});

test("pruning clears expired log contents and compacts large idle histories", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-history-prune-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  using db = await history(home);
  const file = join(home, "jobs.sqlite");
  const log = Buffer.alloc(1024 * 1024, "private expired output");
  const write = () => db.track(spec, t.signal, async job => { job.output(log); return 0; });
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
    return 0;
  });
});

test("automatic placement uses matching successful observations, useful remote work and explicit failure history", async () => {
  const { preferSpan } = await import("../src/placement.ts");
  const local = { ...spec, id: "first", mode: "local" as const, state: "succeeded", started: 0, finished: 1000 };
  const span = { ...local, id: "second", mode: "span" as const, remoteProcesses: 2, finished: 900 };
  assert.equal(preferSpan([], "abc").distributed, false);
  assert.equal(preferSpan([local], "abc").distributed, true);
  assert.equal(preferSpan([local], "other").distributed, false);
  assert.equal(preferSpan([span, local], "abc").distributed, true);
  for (const state of ["unknown", "lost"]) {
    const uncertain = { ...local, id: "third", state, started: 1001, finished: 1100 };
    assert.equal(preferSpan([uncertain, local], "abc").distributed, false);
    assert.equal(preferSpan([uncertain, span, local], "abc").distributed, false);
    assert.equal(preferSpan([{ ...uncertain, workload: "other" }, span, local], "abc").distributed, true);
    assert.equal(preferSpan([{ ...local, started: 1200, finished: 2200 }, uncertain, span], "abc").distributed, true);
  }
  assert.equal(preferSpan([{ ...span, remoteProcesses: 0 }, local], "abc").distributed, false);
  assert.equal(preferSpan([{ ...span, finished: 1020 }, local], "abc").distributed, false);
  assert.equal(preferSpan([{ ...span, state: "unknown" }, span, local], "abc").distributed, false);
  assert.throws(() => parseRunArgs(["--auto", "--on", "peer", "echo"]), /Choose one/);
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
    return 0;
  });
  await follower.promise;
  assert.deepEqual(Buffer.concat(seen), Buffer.concat([first, last]));
});
