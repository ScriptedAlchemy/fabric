import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { active, serveEnvironment } from "../src/environment-session.ts";
import { createEntry, entryPath, parseConfig, workspaceDirectory } from "../src/environment-store.ts";
import { jobCommandLine } from "../src/live-launcher.ts";
import { version } from "../src/build-dir.ts";
import { findLiveSpan, holdStopped, liveJobDirectory, liveLimits, nextStart, runLive, suitableMembers } from "../src/live-span.ts";
import { requirements } from "../src/requirements.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

const digest = letter => letter.repeat(64);
const member = (name, letter, extra = {}) => ({ id: `SHA256:${digest(letter)}`, name, platform: "linux", architecture: "arm64", bootId: `boot-${name}`,
  backend: { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: digest("f") },
  placement: { onlineCpus: 8, cpuList: "0-7", memoryMiB: 8000 }, ...extra });
const members = [member("origin", "a"), member("one", "b"), member("two", "c")];
const job = { network: undefined, size: {}, target: undefined, needs: undefined, architecture: undefined, directories: [] };
const names = (request, record = { network: "direct", shares: ["/repo/.git"] }) =>
  suitableMembers(members, record, { ...job, ...request }).map(({ name }) => name);

test("a job runs on the live Span only when every machine that could take it fits, and never on the origin", () => {
  assert.deepEqual(names({}), ["one", "two"]);
  assert.deepEqual(names({ target: "two" }), ["two"]);
  assert.deepEqual(names({ target: "origin" }), []);
  assert.deepEqual(names({ target: "elsewhere" }), []);
  assert.deepEqual(names({ needs: requirements(["arm", "host=linux"]) }), ["one", "two"]);
  assert.deepEqual(names({ needs: requirements(["host=macos"]) }), []);
  assert.deepEqual(names({ architecture: "amd64" }), []);
  assert.deepEqual(names({ size: { cpus: 9 } }), []);
  assert.deepEqual(names({ size: { memoryMiB: 8001 } }), []);
  assert.deepEqual(names({ network: "direct" }, { network: "isolated" }), []);
  assert.deepEqual(names({ directories: ["/repo/.git/worktrees/a"] }), ["one", "two"]);
  assert.deepEqual(names({ directories: ["/repo/.github"] }), []);
  assert.deepEqual(suitableMembers(members.slice(0, 1), { network: "direct" }, job).map(({ name }) => name), ["origin"]);
});

test("a jobs environment needs a root of its own and no workspace source", () => {
  assert.equal(parseConfig({ root: "/a.tar", jobs: true, shares: ["/repo"] }).jobs, true);
  assert.throws(() => parseConfig({ jobs: true }), /--jobs needs --root/);
  assert.throws(() => parseConfig({ root: "/a.tar", image: "node" }), /either --image or --root/);
  assert.throws(() => parseConfig({ root: "/a.tar", shares: ["/repo"] }), /--share needs --jobs/);
});

test("the command line keeps every byte of its arguments and environment", () => {
  const value = "it's $HOME `id` \"x\"\nnext\\";
  const line = jobCommandLine(["/bin/sh", "-c", 'printf %s "$1|$KEY|${FABRIC_SPAN-unset}"', "sh", value],
    { cwd: "/", env: { KEY: value }, cpus: 2, memoryMiB: 512, disk: "/workspace", binds: [{ source: "/workspace/a", target: "/b c", mode: "ro" }, { source: "/d", target: "/e", mode: "rw" }] });
  const launcher = "'/usr/local/bin/fabric-job' '--user' 'root' '--cwd' '/' '--cpus' '2' '--memory-mib' '512' '--disk' '/workspace' '--bind' '/workspace/a:/b c:ro' '--bind' '/d:/e' '--' ";
  assert.ok(line.startsWith(launcher));
  const output = execFileSync("/bin/sh", ["-c", 'eval "$1"', "sh", line.slice(launcher.length)], { encoding: "utf8", env: { PATH: process.env.PATH, FABRIC_SPAN: "remote" } });
  assert.equal(output, `${value}|${value}|unset`);
});

async function liveSpan(t, run) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "fls-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  // A tar whose header names no ELF file has no architecture of its own.
  const root = join(home, "root.tar");
  const files = join(home, "files");
  await mkdir(files);
  await writeFile(join(files, "etc"), "x");
  execFileSync("tar", ["-cf", root, "-C", files, "etc"]);
  await mkdir(join(home, "environments"), { mode: 0o700 });
  const path = entryPath(join(home, "environments"), "live");
  const record = await createEntry(path, "environment", { root, jobs: true, network: "direct" }, t.signal);
  const { readLocalRoot } = await import("../src/root-architecture.ts");
  const { sha256 } = await readLocalRoot(root, performance.now() + 60_000, t.signal, join(home, "root-digests"));
  const stop = new AbortController(), ready = Promise.withResolvers();
  const serving = serveEnvironment(path, record.id, stop.signal, async () => {
    await writeFile(join(path, "live.json"), JSON.stringify({ id: record.id, version, root: sha256, members }), { mode: 0o600 });
    return { run, async close() {} };
  }, ready.resolve);
  t.after(async () => { stop.abort(); await serving; });
  await Promise.race([ready.promise, serving]);
  return { home, root, path, serving, stop, workspace: await workspaceDirectory(path) };
}

test("concurrent jobs share the live Span and keep their output, exit codes and receipts", { skip: unixSocketUnavailable }, async t => {
  const both = Promise.withResolvers();
  let running = 0;
  const f = await liveSpan(t, async (command, args, io) => {
    assert.equal(command, "/bin/sh");
    assert.equal(io.background, true);
    const id = args.at(-3).slice("/workspace/".length), folder = join(f.workspace, id);
    assert.match(await readFile(join(folder, "command"), "utf8"), /'echo'/);
    const provider = members[++running];
    await writeFile(join(folder, "started"), provider.bootId);
    if (running === 2) both.resolve();
    await both.promise;
    await io.onStdout(Buffer.from(id));
    return { exitCode: 7, signal: null, processes: [{ provider, exit: { status: 7 }, userMs: 3, systemMs: 1, maxRssKiB: 10 }] };
  });
  const span = await findLiveSpan(f.home, { ...job, root: f.root }, t.signal);
  assert.equal(span.record.name, "live");
  const start = async id => {
    const folder = await liveJobDirectory(span, id);
    const output = [], fields = {};
    let exit, receipt;
    const code = await runLive(span, folder.directory, { command: ["echo", id], root: f.root, size: {} }, {
      signal: t.signal, stdout: bytes => { output.push(Buffer.from(bytes)); }, stderr() {}, report() {}, receipt: value => { receipt = value; },
    }, { target: undefined, projectGit: [], job: { id, update: value => Object.assign(fields, value), exited: value => { exit = value; } } });
    await folder.discard();
    await assert.rejects(stat(folder.directory), { code: "ENOENT" });
    return { code, exit, receipt, fields, output: Buffer.concat(output).toString() };
  };
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const results = await Promise.all(ids.map(start));
  assert.deepEqual(results.map(result => result.fields.placement).sort(), ["one", "two"]);
  for (const [index, result] of results.entries()) {
    assert.equal(result.code, 7);
    assert.equal(result.exit, 7);
    assert.equal(result.output, ids[index]);
    assert.equal(result.receipt.job, ids[index]);
    assert.equal(result.receipt.root.cache, "hit");
    assert.ok(["one", "two"].includes(result.receipt.provider.name));
    assert.equal(result.fields.resources[0].cpuMs, 4);
  }
});

test("a timeout kills the job, a lost machine ends its job as lost, and a lost Span leaves the outcome unknown", { skip: unixSocketUnavailable }, async t => {
  let killed = false;
  const f = await liveSpan(t, async (_command, args, io) => {
    const id = args.at(-3).slice("/workspace/".length);
    const lost = [{ provider: members[1], exit: { error: "Span member one: session closed" }, userMs: null, systemMs: null, maxRssKiB: null }];
    if (id.startsWith("9")) return { exitCode: 137, signal: null, processes: lost };
    if (id.startsWith("7")) return { exitCode: 125, signal: null, processes: [] };
    await writeFile(join(f.workspace, id, "started"), members[1].bootId);
    if (id.startsWith("5")) return { exitCode: 137, signal: null, processes: lost };
    if (id.startsWith("3")) return { exitCode: null, signal: null, error: "provider disappeared", processes: [] };
    await new Promise(resolve => io.signal.addEventListener("abort", resolve, { once: true }));
    killed = true;
    throw io.signal.reason;
  });
  const span = await findLiveSpan(f.home, { ...job, root: f.root }, t.signal);
  const start = async (id, timeoutMs) => {
    const folder = await liveJobDirectory(span, id), fields = {};
    const code = await runLive(span, folder.directory, { command: ["sleep"], root: f.root, size: {}, ...(timeoutMs && { timeoutMs }) },
      { signal: t.signal, stdout() {}, stderr() {}, report() {} },
      { target: undefined, projectGit: [], job: { id, update: value => Object.assign(fields, value), exited() { assert.fail("no exit was confirmed"); } } });
    return { code, state: fields.state };
  };
  assert.deepEqual(await start("33333333-3333-4333-8333-333333333333"), { code: 1, state: "unknown" });
  assert.deepEqual(await start("55555555-5555-4555-8555-555555555555"), { code: 1, state: "lost" });
  // The lost guest may still be running and start the command, so this job must not get a second guest.
  assert.deepEqual(await start("99999999-9999-4999-8999-999999999999"), { code: 1, state: "lost" });
  assert.deepEqual(await start("44444444-4444-4444-8444-444444444444", 50), { code: 1, state: "killed" });
  assert.equal(killed, true);
  // Nothing of these two started, so the caller boots a guest for them.
  assert.deepEqual(await start("77777777-7777-4777-8777-777777777777"), { code: undefined, state: undefined });
  f.stop.abort();
  await f.serving;
  assert.deepEqual(await start("88888888-8888-4888-8888-888888888888"), { code: undefined, state: undefined });
});

test("another root, a stopped Span and a home without environments leave the job to the fleet", { skip: unixSocketUnavailable }, async t => {
  const f = await liveSpan(t, async () => assert.fail("no job runs"));
  const other = join(f.home, "other.tar");
  execFileSync("tar", ["-cf", other, "-C", f.home, "root.tar"]);
  assert.equal(await findLiveSpan(f.home, { ...job, root: other }, t.signal), undefined);
  assert.equal(await findLiveSpan(join(f.home, "files"), { ...job, root: f.root }, t.signal), undefined);
  const stopped = entryPath(join(f.home, "environments"), "stopped");
  await createEntry(stopped, "environment", { root: other, jobs: true }, t.signal);
  await writeFile(join(stopped, "live.json"), "{}", { mode: 0o600 });
  assert.equal(await findLiveSpan(f.home, { ...job, root: other }, t.signal), undefined);
});

test("a job's folder goes with the job, unless it holds files whose export may still be shared", { skip: unixSocketUnavailable }, async t => {
  const f = await liveSpan(t, async () => assert.fail("no job runs"));
  const span = await findLiveSpan(f.home, { ...job, root: f.root }, t.signal);
  for (const kept of [false, true]) {
    const folder = await liveJobDirectory(span, kept ? "kept" : "gone");
    for (const file of ["launch", "command", "started"]) await writeFile(join(folder.directory, file), "");
    if (kept) await mkdir(join(folder.directory, "copy-1"));
    await folder.discard();
    if (kept) assert.deepEqual(await readdir(folder.directory), ["copy-1"]);
    else await assert.rejects(stat(folder.directory), { code: "ENOENT" });
  }
});

test("a run that needs a Span that is down starts it for later runs, unless its owner stopped it", { skip: unixSocketUnavailable }, async t => {
  const f = await liveSpan(t, async () => assert.fail("no job runs"));
  const down = entryPath(join(f.home, "environments"), "down");
  await createEntry(down, "environment", { root: f.root, jobs: true, network: "direct" }, t.signal);
  const started = [];
  const find = (extra = {}) => findLiveSpan(f.home, { ...job, root: f.root, ...extra }, t.signal, async (_path, name) => { started.push(name); });
  await find();
  assert.deepEqual(started, ["down"]);
  const other = join(f.home, "other.tar");
  execFileSync("tar", ["-cf", other, "-C", f.home, "root.tar"]);
  await find({ root: other });
  assert.deepEqual(started, ["down"], "a run with another root starts nothing");
  await holdStopped(down, true);
  assert.equal((await stat(join(down, "stopped"))).isFile(), true);
  await findLiveSpan(f.home, { ...job, root: f.root }, t.signal);
  await assert.rejects(stat(join(down, "last-start")), { code: "ENOENT" });
});

test("a failed start is tried again after 20 seconds, doubling to ten minutes", () => {
  assert.equal(nextStart(undefined), 0);
  assert.deepEqual([0, 1, 4, 5, 50].map(failures => nextStart({ at: 0, failures }) / 1000), [20, 40, 320, 600, 600]);
  assert.ok(liveLimits.stopAfterMs + liveLimits.finishWithinMs <= 8 * 3_600_000);
});

test("a live Span of another build or one that was retired takes no more jobs, and ends after its last one", { skip: unixSocketUnavailable }, async t => {
  const release = Promise.withResolvers(), begun = Promise.withResolvers();
  const f = await liveSpan(t, async (_command, args) => {
    await writeFile(join(f.workspace, args.at(-3).slice("/workspace/".length), "started"), members[1].bootId);
    begun.resolve();
    await release.promise;
    return { exitCode: 0, signal: null, processes: [{ provider: members[1], exit: { status: 0 }, userMs: 1, systemMs: 1, maxRssKiB: 1 }] };
  });
  const span = await findLiveSpan(f.home, { ...job, root: f.root }, t.signal);
  const id = "66666666-6666-4666-8666-666666666666", folder = await liveJobDirectory(span, id);
  const running = runLive(span, folder.directory, { command: ["true"], root: f.root, size: {} }, { signal: t.signal, stdout() {}, stderr() {}, report() {} },
    { target: undefined, projectGit: [], job: { id, update() {}, exited() {} } });
  await begun.promise;
  const file = join(f.path, "live.json");
  await writeFile(file, (await readFile(file, "utf8")).replace(version, "another"), { mode: 0o600 });
  assert.equal(await findLiveSpan(f.home, { ...job, root: f.root }, t.signal), undefined);
  await assert.rejects(stat(file), { code: "ENOENT" });
  release.resolve();
  assert.equal(await running, 0);
  await f.serving;
  assert.equal(active(f.path), false);
});
