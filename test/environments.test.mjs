import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mainModule } from "../packages/cli/src/build-dir.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";

async function run(home, args, input, signal) {
  const child = spawn(process.execPath, [mainModule, "env", ...args], { env: { ...process.env, FABRIC_HOME: home }, signal });
  const closed = once(child, "close");
  child.stdin.end(input);
  const [stdout, stderr, [code, reason]] = await Promise.all([buffer(child.stdout), buffer(child.stderr), closed]);
  if (code !== 0) throw new Error(stderr.toString() || `Environment command exited ${reason ?? code}`);
  return stdout;
}

async function runEnvironmentLossRegression(t, loss) {
  const { needsFederationBuild } = await import("./built-checkout.mjs");
  if (needsFederationBuild) { t.skip(needsFederationBuild); return; }

  const root = await realpath(await mkdtemp(join(tmpdir(), "fabric-env-loss-")));
  const home = join(root, "home");
  const env = { ...process.env, FABRIC_HOME: home };
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.allSettled(children.map(child => child.closed));
    await rm(root, { recursive: true, force: true });
  });

  const spawnCli = (args, ipc = false) => {
    const stdio = ["ignore", "pipe", "pipe"];
    if (ipc) stdio.push("ipc");
    const child = spawn(process.execPath, [mainModule, ...args], { env, stdio });
    child.closed = once(child, ipc ? "exit" : "close").then(([code, signal]) => ({ code, signal }));
    children.push(child);
    return child;
  };
  const startProvider = async () => {
    const child = spawnCli([
      "up", "--fabric-name", "env-loss", "--name", "loss",
      "--listen", "127.0.0.1:0", "--no-announce",
    ]);
    let output = "";
    const ready = Promise.withResolvers();
    const onOutput = chunk => {
      output += chunk;
      if (/Fabric .* at https:\/\/127\.0\.0\.1:\d+/.test(output)) ready.resolve();
    };
    child.stdout.setEncoding("utf8").on("data", onOutput);
    child.stderr.setEncoding("utf8").on("data", onOutput);
    child.once("close", (code, signal) => ready.reject(new Error(`provider closed early (${signal ?? code}): ${output}`)));
    await ready.promise;
    return child;
  };

  const name = loss === "provider" ? "provider-loss" : "worker-crash";
  const token = randomUUID();
  const expectedWitness = `${token}\n`;
  const provider = await startProvider();
  await run(home, [
    "create", name, "--backend", "wasm", "--cpus", "1",
    "--memory-mib", "256", "--on", "loss",
  ]);
  const path = join(home, "environments", `environment-${name}`);
  const record = JSON.parse(await readFile(join(path, "environment.json"), "utf8"));

  // Adopt the worker exactly as env start does so the fixture owns the process it kills.
  const worker = spawnCli(["env", "_serve", name, record.id], true);
  let workerLogs = "";
  worker.stderr.setEncoding("utf8").on("data", chunk => { workerLogs += chunk; });
  const workerReady = Promise.withResolvers();
  worker.once("message", message => message === "ready"
    ? workerReady.resolve()
    : workerReady.reject(new Error(`worker rejected startup: ${String(message)}`)));
  worker.once("exit", (code, signal) => workerReady.reject(new Error(`worker closed early (${signal ?? code}): ${workerLogs}`)));
  await workerReady.promise;
  await Promise.race([
    new Promise((resolve, reject) => worker.send("adopt", error => error ? reject(error) : resolve())),
    worker.closed.then(closed => { throw new Error(`worker closed before adoption: ${JSON.stringify(closed)} ${workerLogs}`); }),
  ]);

  worker.disconnect();
  const staging = join(home, "staging", "span");
  assert.equal((await readdir(staging)).length, 1);
  const script = `echo '${token}' >> witness; echo BARRIER; exec sleep 9999`;
  const exec = spawnCli(["env", "exec", name, "--", "sh", "-ec", script]);
  let stdout = "", stderr = "";
  const barrier = Promise.withResolvers();
  exec.stdout.setEncoding("utf8").on("data", chunk => {
    stdout += chunk;
    if (stdout.includes("BARRIER")) barrier.resolve();
  });
  exec.stderr.setEncoding("utf8").on("data", chunk => {
    stderr += chunk;
  });
  exec.once("close", (code, signal) =>
    barrier.reject(new Error(`witness closed before BARRIER (${signal ?? code}): ${stderr}`)));
  await barrier.promise;

  const workspace = join(path, "workspace");
  assert.equal(await readFile(join(workspace, "witness"), "utf8"), expectedWitness);

  if (loss === "provider") {
    provider.kill("SIGKILL");
    await provider.closed;
    await worker.closed;
  } else {
    worker.kill("SIGKILL");
    assert.deepEqual(await worker.closed, { code: null, signal: "SIGKILL" });
  }

  const outcome = await exec.closed;
  assert.equal(outcome.code, 1, stderr);
  assert.match(stderr, /could not confirm exit|disconnected before confirming exit/);
  assert.match(stderr, /Check for side effects before retrying/);

  const jobId = stderr.match(/fabric: job ([0-9a-f-]{36})/)?.[1];
  assert.ok(jobId, stderr);
  const inspected = await promisify(execFile)(process.execPath, [mainModule, "inspect", jobId, "--json"], { env, signal: t.signal });
  const job = JSON.parse(inspected.stdout);
  assert.equal(job.state, "unknown");
  assert.equal(job.exitCode, undefined);
  assert.match(job.problem, /could not confirm exit|disconnected before confirming exit/);
  assert.match(job.problem, /Check for side effects before retrying/);

  const recoveryProvider = loss === "provider" ? await startProvider() : provider;
  try {
    const recovered = await run(home, ["exec", name, "--", "cat", "witness"], undefined, t.signal);
    assert.equal(recovered.toString(), expectedWitness);
    const prior = await promisify(execFile)(process.execPath, [mainModule, "inspect", jobId, "--json"], { env, signal: t.signal });
    assert.equal(JSON.parse(prior.stdout).state, "unknown");
  } finally {
    await run(home, ["stop", name]);
  }

  assert.equal(await readFile(join(workspace, "witness"), "utf8"), expectedWitness);
  await assert.rejects(readFile(join(path, "owner")), { code: "ENOENT" });
  assert.deepEqual(await readdir(staging), []);
  const listed = JSON.parse((await run(home, ["list", "--json"])).toString());
  assert.deepEqual(listed.map(entry => [entry.name, entry.state]), [[name, "stopped"]]);

  recoveryProvider.kill("SIGTERM");
  await recoveryProvider.closed;
}

test("environment snapshots, forks and scoped files preserve independent contents and reject links", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-env-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "state"), source = join(root, "source");
  const env = (...args) => run(home, args);
  await mkdir(source);
  await writeFile(join(source, "hello"), "original");
  await chmod(join(source, "hello"), 0o775);
  await symlink(root, join(source, "escape"));
  await link(join(source, "hello"), join(source, "other-name"));
  await env("create", "work", "--from", source, "--backend", "wasm", "--memory-mib", "256", "--cpus", "2", "--on", "alpha");
  const copied = join(home, "environments", "environment-work", "workspace");
  assert.equal((await stat(join(copied, "hello"))).ino, (await stat(join(copied, "other-name"))).ino);
  assert.notEqual((await stat(join(source, "hello"))).ino, (await stat(join(copied, "hello"))).ino);
  await assert.rejects(env("create", "work"), /already exists/);
  await assert.rejects(env("read", "work", "escape/source/hello"), /symlink/);
  await assert.rejects(env("write", "work", "escape"), /regular workspace file/);
  await assert.rejects(env("write", "work", "missing/child"), /existing workspace directory/);
  await assert.rejects(env("write", "work", "../environment.json"), /relative file path/);
  await assert.rejects(env("remove", "../source"), /name of 1/);
  const data = Buffer.from([0, 255, 42]);
  await run(home, ["write", "work", "hello"], data);
  assert.equal((await stat(join(copied, "hello"))).mode & 0o777, 0o775);
  assert.equal(await readFile(join(copied, "other-name"), "utf8"), "original");
  await env("snapshot", "work", "baseline");
  await env("fork", "baseline", "variant");
  await run(home, ["write", "variant", "hello"], "changed");
  assert.deepEqual(await env("read", "work", "hello"), data);
  assert.equal((await env("read", "variant", "hello")).toString(), "changed");
  const list = JSON.parse(await env("list", "--json"));
  assert.deepEqual(list.map(e => [e.name, e.state]), [["variant", "stopped"], ["work", "stopped"], ["baseline", "snapshot"]]);
  assert.equal(new Set(list.map(e => e.id)).size, 3);
  for (const e of list) assert.deepEqual([e.provider, e.backend, e.memoryMiB, e.cpus], ["alpha", "wasm", 256, 2]);
  await env("remove", "variant");
  await env("remove", "work");
  await env("fork", "baseline", "restored");
  await env("remove-snapshot", "baseline");
  assert.deepEqual(await env("read", "restored", "hello"), data);
  await env("remove", "restored");
  assert.deepEqual(JSON.parse(await env("list", "--json")), []);
  assert.equal(await readFile(join(source, "hello"), "utf8"), "original");
  assert.deepEqual(await readdir(join(home, "environments")), ["catalog.sqlite"]);
});

test("invalid sizes leave no environment and interrupted sessions protect their files until withdrawal", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-env-interrupted-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = (...args) => run(home, args);
  await assert.rejects(env("create", "work", "--from", home), /Omit --from for an empty workspace/);
  await assert.rejects(env("create", "work", "--cpus", "1e2"), /--cpus needs a whole number/);
  await assert.rejects(env("create", "work", "--backend", "wasm", "--memory-mib", "4096"), /at most 2048 MiB/);
  await assert.rejects(env("create", "work", "--backend", "wasm", "--memory-mib", "64", "--cpus", "8"), /CPU state/);
  await env("create", "work");
  const [{ id }] = JSON.parse(await env("list", "--json"));
  const path = join(home, "environments", "environment-work");
  await writeFile(join(path, "owner"), id, { mode: 0o600 });
  assert.equal(JSON.parse(await env("list", "--json"))[0].state, "interrupted");
  for (const args of [["resume", "work"], ["snapshot", "work", "copy"], ["write", "work", "file"], ["remove", "work"]]) {
    await assert.rejects(env(...args), /fabric env stop work/);
  }
  await assert.rejects(env("stop", "work"), /retry fabric env stop work/);
  assert.equal(await readFile(join(path, "owner"), "utf8"), id);
});

test("a persistent Wasm guest keeps its boot and shell files, then resumes from a workspace snapshot", {
  skip: unixSocketUnavailable,
}, async t => {
  const { needsFederationBuild } = await import("./built-checkout.mjs");
  if (needsFederationBuild) { t.skip(needsFederationBuild); return; }
  await using fleet = await startLoopbackFleet(t.signal);
  const env = (...args) => run(fleet.home, args, undefined, t.signal);
  try {
    await env("create", "dev", "--backend", "wasm", "--cpus", "1", "--memory-mib", "256");
    const boot = await env("exec", "dev", "--", "sh", "-ec", 'echo durable > state; echo transient > /tmp/live; cat /proc/sys/kernel/random/boot_id');
    assert.match(boot.toString().trim(), /^[a-f0-9-]{36}$/);
    await env("start", "dev");
    await env("resume", "dev");
    const bytes = Buffer.from([0, 255, 10, 7]);
    assert.deepEqual(await run(fleet.home, ["exec", "dev", "--stdin", "--", "cat"], bytes, t.signal), bytes);
    const shell = await run(fleet.home, ["shell", "dev"], 'cat /proc/sys/kernel/random/boot_id; cat state /tmp/live; exit\n', t.signal);
    assert.equal(shell.toString(), boot.toString() + "durable\ntransient\n");
    assert.equal(JSON.parse(await env("list", "--json"))[0].state, "running");
    const [job] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
    assert.equal(job.exitCode, 0);
    assert.equal(job.mode, "environment");
    assert.equal(job.placement, "fleet-1");
    assert.ok(job.receipt.processes > 0);
    assert.equal((await fleet.run(["logs", job.id])).stdout, shell.toString());
    await promisify(execFile)("python3", [fileURLToPath(new URL("./fixtures/environment-terminal.py", import.meta.url)),
      process.execPath, mainModule, "env", "shell", "dev"], { env: { ...process.env, FABRIC_HOME: fleet.home }, signal: t.signal });
    await assert.rejects(env("snapshot", "dev", "live"), /Stop dev first/);
    await assert.rejects(env("read", "dev", "state"), /Stop dev first/);
    await assert.rejects(env("remove", "dev"), /Stop dev first/);
    await env("stop", "dev");
    assert.deepEqual(await readdir(join(fleet.home, "staging", "span")), []);
    await env("stop", "dev");
    await env("snapshot", "dev", "checkpoint");
    await env("fork", "checkpoint", "variant");
    const file = await env("exec", "variant", "--", "sh", "-ec", "test ! -e /tmp/live; cat state; echo changed > state");
    assert.equal(file.toString(), "durable\n");
    await env("stop", "variant");
    await env("resume", "dev");
    assert.equal((await env("exec", "dev", "--", "sh", "-ec", "test ! -e /tmp/live; cat state")).toString(), "durable\n");
  } finally {
    for (const name of ["variant", "dev"]) await env("stop", name).catch(() => {});
  }
});

for (const loss of ["provider", "worker"]) {
  test(`environment ${loss} loss leaves the outcome unknown and recovery preserves the write exactly once`, {
    skip: unixSocketUnavailable, timeout: 120_000,
  }, t => runEnvironmentLossRegression(t, loss));
}

test("an environment start says once why it waits, then starts when its provider has room", {
  skip: unixSocketUnavailable, timeout: 120_000,
}, async t => {
  const { needsFederationBuild } = await import("./built-checkout.mjs");
  if (needsFederationBuild) { t.skip(needsFederationBuild); return; }

  await using fleet = await startLoopbackFleet(t.signal);
  const { home } = fleet;
  await run(home, ["create", "patient", "--backend", "wasm", "--cpus", "1", "--memory-mib", "256"], undefined, t.signal);
  const quiet = when => promisify(execFile)(process.execPath, [mainModule, "quiet", when], { env: { ...process.env, FABRIC_HOME: home } });
  await quiet("30m");
  const start = spawn(process.execPath, [mainModule, "env", "start", "patient"],
    { env: { ...process.env, FABRIC_HOME: home }, stdio: ["ignore", "ignore", "pipe"], signal: t.signal });
  const closed = once(start, "close");
  let said = "";
  const waiting = Promise.withResolvers();
  start.stderr.setEncoding("utf8").on("data", text => {
    said += text;
    if (said.includes("Waiting for capacity")) waiting.resolve();
  });
  await Promise.race([waiting.promise, closed.then(() => { throw new Error(`The start ended without waiting: ${said}`); })]);
  await quiet("off");
  assert.deepEqual(await closed, [0, null], said);
  await run(home, ["stop", "patient"], undefined, t.signal);
  assert.match(said, /^fabric: Waiting for capacity to start patient\. \S+: .*(?:paused|quiet).*\.$/m);
  assert.equal(said.match(/Waiting for capacity/g).length, 1);
});
