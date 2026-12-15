import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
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

test("automatic placement uses matching successful observations, useful remote work and explicit failure history", async () => {
  const { preferSpan } = await import("../src/placement.ts");
  const local = { ...spec, id: "first", mode: "local" as const, state: "succeeded", started: 0, finished: 1000 };
  const span = { ...local, id: "second", mode: "span" as const, remoteProcesses: 2, finished: 900 };
  assert.equal(preferSpan([], "abc").distributed, false);
  assert.equal(preferSpan([local], "abc").distributed, true);
  assert.equal(preferSpan([local], "other").distributed, false);
  assert.equal(preferSpan([span, local], "abc").distributed, true);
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
  await db.track(spec, t.signal, async job => {
    job.output(Buffer.from("sensitive output"));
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
  assert.equal(await read("/logs/" + job.id), "sensitive output");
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
