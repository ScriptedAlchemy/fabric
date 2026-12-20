import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tar } from "../../../test/root-tar.mjs";
import { control } from "./support/fleet-image-boundaries.mjs";

const boundaries = new URL("./support/fleet-image-boundaries.mjs", import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith("/cli/src/fleet.ts") && ["./enrollment.ts", "@fabric/guest/rdma"].includes(specifier)) {
    return { url: boundaries, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { runFleet } = await import("../src/fleet.ts");
hooks.deregister();

const image = "fabric-test/tools:current";
const identity = revision => `sha256:${revision.repeat(64)}`;
const provider = (letter, name, architecture) => {
  const id = `SHA256:${letter.repeat(64)}`;
  return { state: "ready", capabilities: { id, name, architecture, backends: [{ kind: "wasm" }, { kind: "native-vm" }],
    limits: { cores: 8, capacitySlots: 8, maxGuestMemoryMiB: 8192 } },
  offer: { provider: id, freeCores: 8, freeSlots: 8, freeMemoryMiB: 8192, freeGuestBudgetMiB: 8192, at: 0 } };
};
const alpha = provider("a", "alpha", "arm64"), beta = provider("b", "beta", "amd64");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-fleet-image-"));
  const home = join(directory, "home"), bin = join(directory, "bin");
  await mkdir(bin);
  const log = join(directory, "docker-log"), revision = join(directory, "revision");
  await mkdir(log);
  await writeFile(revision, "a");
  for (const name of ["a", "b"]) await writeFile(join(directory, `${name}.tar`), tar([{ path: "generation", data: `${name}\n` }]));
  // Docker describes every platform it is asked for, as its containerd store does for a multi-platform image.
  await writeFile(join(bin, "docker"), `#!${process.execPath}
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2), directory = ${JSON.stringify(directory)};
const record = join(directory, "docker-log", String(process.pid));
writeFileSync(record + ".partial", JSON.stringify(args));
renameSync(record + ".partial", record + ".json");
const current = readFileSync(join(directory, "revision"), "utf8");
const platform = args.includes("--platform") ? args[args.indexOf("--platform") + 1] : "linux/riscv64";
switch (args[0]) {
  case "image":
    console.log(JSON.stringify([{ Id: "sha256:" + current.repeat(64), Os: "linux", Architecture: platform.slice(6),
      Config: { Env: ["PATH=/bin"], Cmd: ["/bin/true"] } }]));
    break;
  case "create": writeFileSync(join(directory, args[args.indexOf("--name") + 1]), args.at(-1)); break;
  case "export": {
    if (process.env.FABRIC_TEST_DOCKER === "interrupt") {
      writeFileSync(1, "partial");
      mkdirSync(join(directory, "export-waiting"));
      setInterval(() => {}, 1000);
      break;
    }
    writeFileSync(1, readFileSync(join(directory, readFileSync(join(directory, args.at(-1)), "utf8").at(-1) + ".tar")));
    break;
  }
  case "rm": rmSync(join(directory, args.at(-1))); break;
  default: throw new Error("unexpected Docker arguments " + args);
}
`, { mode: 0o700 });
  const saved = { PATH: process.env.PATH, FABRIC_HOME: process.env.FABRIC_HOME, FABRIC_TEST_DOCKER: process.env.FABRIC_TEST_DOCKER };
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.FABRIC_HOME = home;
  control.jobs = [];
  control.schedule = undefined;
  control.views = [alpha];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  const commands = async () => Promise.all((await readdir(log)).filter(name => name.endsWith(".json"))
    .map(async name => JSON.parse(await readFile(join(log, name), "utf8"))));
  const count = async action => (await commands()).filter(([name]) => name === action).length;
  const reports = [];
  const run = ({ platform, signal = t.signal } = {}) => runFleet({ size: {} }, image, platform, {
    signal, stdout: () => {}, stderr: () => {}, report: line => reports.push(line),
  }, { mounts: [], deadlineMs: 60_000, job: { id: "queued", update() {}, exited() { assert.fail("Queued job exited"); } } });
  const entries = async () => existsSync(join(home, "image-archives"))
    ? (await readdir(join(home, "image-archives"))).filter(name => /^[a-f0-9]{64}$/.test(name)) : [];
  return { directory, home, revision, commands, count, run, reports, entries };
}

test("a fleet image is exported once per image ID for its providers' platform, and a retag is exported anew", async t => {
  const { directory, revision, count, commands, run, entries } = await fixture(t);
  let streamed = [];
  control.schedule = async (jobs, options) => {
    const chunks = [];
    for await (const chunk of options.rootArchive(jobs[0].root)) chunks.push(chunk);
    streamed.push(Buffer.concat(chunks));
    return jobs.map((_job, index) => ({ index, refusals: [], outcome: { status: "queued", reason: [] } }));
  };
  assert.equal(await run(), 1);
  const [first] = control.jobs;
  assert.equal(first.architecture, "arm64");
  assert.equal(first.root.sha256, createHash("sha256").update(await readFile(join(directory, "a.tar"))).digest("hex"));
  assert.deepEqual(streamed[0], await readFile(join(directory, "a.tar")));
  assert.equal(await count("export"), 1);
  for (const command of await commands()) {
    if (command[0] === "create" || command[0] === "pull") assert.equal(command[command.indexOf("--platform") + 1], "linux/arm64");
  }

  assert.equal(await run(), 1);
  assert.equal(await count("export"), 1, "the same image ID is not exported again");
  assert.deepEqual(control.jobs[1].root, first.root);
  assert.deepEqual(streamed[1], streamed[0]);

  await writeFile(revision, "b");
  assert.equal(await run(), 1);
  assert.equal(await count("export"), 2);
  assert.notEqual(control.jobs[2].root.sha256, first.root.sha256);
  assert.equal((await entries()).length, 1, "the retag replaced the earlier ID's archive");
});

test("concurrent fleet runs of one image share one export", async t => {
  const { count, run } = await fixture(t);
  assert.deepEqual(await Promise.all([run(), run()]), [1, 1]);
  assert.equal(await count("export"), 1);
  assert.deepEqual(control.jobs[0].root, control.jobs[1].root);
});

test("a fleet image refuses an ambiguous or missing platform before any Docker command", async t => {
  const { commands, run, count } = await fixture(t);
  control.views = [alpha, beta];
  await assert.rejects(run(), /Choose a platform for image fabric-test\/tools:current with --platform\. Ready native VM providers run linux\/amd64 on beta; linux\/arm64 on alpha\./);
  control.views = [{ ...alpha, capabilities: { ...alpha.capabilities, backends: [{ kind: "wasm" }] } }];
  await assert.rejects(run(), /No ready provider runs native VM guests, which image fabric-test\/tools:current needs\./);
  await assert.rejects(run({ platform: "riscv64" }), /No ready provider runs linux\/riscv64 native VM guests/);
  assert.deepEqual(await commands(), []);
  assert.deepEqual(control.jobs, []);

  // An explicit platform resolves, exports and places for that platform alone.
  control.views = [alpha, beta];
  assert.equal(await run({ platform: "amd64" }), 1);
  assert.equal(control.jobs[0].architecture, "amd64");
  assert.equal(await count("export"), 1);
  for (const command of await commands()) {
    if (command[0] === "create") assert.equal(command[command.indexOf("--platform") + 1], "linux/amd64");
  }
});

test("a cancelled fleet export removes its container and keeps no archive", async t => {
  const { directory, count, run, entries, home } = await fixture(t);
  process.env.FABRIC_TEST_DOCKER = "interrupt";
  const stop = new AbortController(), reason = new Error("caller cancelled the export");
  const running = run({ signal: AbortSignal.any([t.signal, stop.signal]) });
  const cancelled = assert.rejects(running, error => error === reason);
  let finished = false;
  void cancelled.then(() => { finished = true; }, () => { finished = true; });
  while (!finished && !existsSync(join(directory, "export-waiting"))) {
    t.signal.throwIfAborted();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(finished, false, "the export must reach the partial archive before cancellation");
  stop.abort(reason);
  await cancelled;
  assert.equal(await count("rm"), 1);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith("fabric-image-")), []);
  assert.deepEqual(await entries(), []);
  assert.deepEqual((await readdir(join(home, "image-archives"))).filter(name => !name.endsWith(".build.lock")), []);
  assert.deepEqual(control.jobs, []);
  delete process.env.FABRIC_TEST_DOCKER;
  assert.equal(await run(), 1);
  assert.equal(control.jobs.length, 1);
});

test("the scheduler only receives the admission time left after preparing the project environment", async t => {
  const { home, directory } = await fixture(t);
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  const budgets = [];
  control.schedule = async (_, { deadlineMs }) => {
    budgets.push(deadlineMs);
    return [{ index: 0, refusals: [], outcome: { status: "queued", reason: [] } }];
  };
  const run = cost => runFleet({ root: join(directory, "a.tar"), command: ["true"], size: {} }, undefined, "arm64",
    { signal: t.signal, report() {} }, { home, mounts: [], deadlineMs: 90_000, rootDeadline: now + 30_000,
      async cacheEnv() { now += cost; return {}; }, job: { id: "project", update() {} } });
  assert.equal(await run(17_000), 1);
  await assert.rejects(run(30_000), /Admission deadline elapsed before guest submission/);
  await assert.rejects(run(31_000), /Admission deadline elapsed before guest submission/);
  assert.deepEqual(budgets, [13_000]);
});
