import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { history, readHistory } from "../src/jobs.ts";
import { jobHighlights } from "../src/job-summary.ts";
import { parseRunArgs } from "../src/run.ts";
import { projectDirectory } from "../src/project.ts";

const spec = { program: "echo", placement: "local", reason: "pinned", workload: "abc" };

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
  const run = cli("run", "--on", "missing", "--no-project", "true");
  assert.equal(run.status, 1, run.stderr);
  const id = /fabric: job ([0-9a-f-]{36}) /.exec(run.stderr)?.[1];
  assert.ok(id, run.stderr);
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

test("automatic placement uses matching successful observations, useful remote work and explicit failure history", async () => {
  const { preferSpan } = await import("../src/placement.ts");
  const local = { ...spec, id: "first", mode: "local" as const, state: "succeeded", started: 0, finished: 1000 };
  const distribution = { providers: 2, usedProviders: 1, originProcesses: 1, remoteProcesses: 2, successfulRemoteProcesses: 2 };
  const span = { ...local, id: "second", mode: "span" as const, remoteProcesses: 2, distribution, finished: 900 };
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
  assert.equal(preferSpan([{ ...span, distribution: { ...distribution, successfulRemoteProcesses: 0 } }, local], "abc").distributed, false);
  assert.equal(preferSpan([{ ...span, finished: 1020 }, local], "abc").distributed, false);
  assert.equal(preferSpan([{ ...span, state: "unknown" }, span, local], "abc").distributed, false);
  assert.throws(() => parseRunArgs(["--auto", "--on", "peer", "echo"]), /Choose one/);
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
  await using server = await serveDashboard([{ home, control: openControl({ home }) }]);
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

test("the dashboard merges several homes, names each job's home and reads its output from that home", async t => {
  const { serveDashboard } = await import("../src/dashboard.ts");
  const { openControl } = await import("../src/exposes/control.ts");
  const homes = await Promise.all(["first", "second", "empty"].map(name => mkdtemp(join(tmpdir(), `fabric-ui-${name}-`))));
  t.after(() => Promise.all(homes.map(home => rm(home, { recursive: true, force: true }))));
  const ids: string[] = [];
  for (const [index, home] of homes.slice(0, 2).entries()) {
    using db = await history(home);
    await db.track(spec, t.signal, async job => {
      ids.push(job.id);
      job.output(Buffer.from(`output ${index}`));
      job.exited(index);
      return index;
    });
  }
  await using server = await serveDashboard(homes.map(home => ({ home, control: openControl({ home }) })));
  const { origin, hash } = server.url;
  const headers = { origin, authorization: "Bearer " + hash.slice(1) };
  const post = (path: string) => fetch(origin + path, { method: "POST", headers });
  const jobs = await (await post("/jobs")).json();
  assert.ok(jobs[0].started >= jobs[1].started);
  assert.deepEqual(jobs.map((job: { id: string; home: number; exitCode: number }) => [job.home, job.id, job.exitCode]).sort(),
    [[0, ids[0], 0], [1, ids[1], 1]]);
  for (const [index, id] of ids.entries()) assert.equal(await (await post("/logs/" + id)).text(), `output ${index}`);
  const missing = await post("/logs/" + randomUUID());
  assert.deepEqual([missing.status, (await missing.json()).error], [502, "No matching job."]);
  const fleet = await (await post("/machines")).json();
  assert.deepEqual([fleet.name, fleet.machines], [null, []]);
  assert.deepEqual(fleet.homes.map((entry: { home: string; name: null }) => [entry.home, entry.name]), homes.map(home => [home, null]));
  assert.match(fleet.homes[2].message, /No running provider/);
  const storage = await (await post("/storage")).json();
  assert.deepEqual(storage.map((entry: { usage: { owner: string }[] }) => entry.usage[0]?.owner), ["history", "history", undefined]);
  const twice = spawnSync(process.execPath, [mainModule, "dashboard", "--home", homes[0]!, "--home", homes[0]!], { encoding: "utf8" });
  assert.notEqual(twice.status, 0);
  assert.match(twice.stderr, /each Fabric home once/);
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
