import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { mainModule } from "../packages/cli/src/build-dir.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { requirements, matchesRequirements } from "../packages/cli/src/requirements.ts";
import { createFabric } from "../packages/cli/src/sdk.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

const built = unixSocketUnavailable || needsFederationBuild;
const execute = promisify(execFile);
const host = process.platform === "darwin" ? "macos" : "linux";
const other = host === "macos" ? "linux" : "macos";
const arch = process.arch === "x64" ? "x64" : "arm";
const native = await checkNative();

async function directory(t) {
  const cwd = await mkdtemp(join(tmpdir(), "fabric-on-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

test("requirements are conjunctive, distinguish host and guest OS and refuse incompatible fallbacks", () => {
  const ready = { id: "SHA256:mac", name: "mac", platform: "darwin", architecture: "arm64", backends: [{ kind: "native-vm" }, { kind: "wasm" }] };
  const match = (...terms) => matchesRequirements(requirements(terms), ready);
  assert.ok(match("arm,linux", "host=macos"));
  assert.ok(match("native", "aarch64"));
  assert.ok(!match("x64"));
  assert.ok(!match("host=linux"));
  assert.ok(match("native,not=other"));
  for (const name of ["mac", "SHA256:mac"]) assert.ok(!match("native", `not=other,not=${name}`));
  assert.ok(!matchesRequirements(requirements(["cuda"], true), ready));
  assert.throws(() => requirements(["cuda", "macos"], true), /Incompatible/);
  assert.ok(!matchesRequirements(requirements(["arm"]), { ...ready, backends: [{ kind: "wasm" }] }));
  assert.ok(!matchesRequirements(requirements(["arm"]), { ...ready, nativeAdmissionRefusal: "no disk" }));
  for (const list of [[], ["arm,"], ["arm", "amd64"], ["native", "wasm"], ["arm,wasm"], ["cuda"], ["macos"], ["unknown"], ["not="]]) {
    assert.throws(() => requirements(list), /requirement|workspace/);
  }
});

test("plans hide arguments, never probe hosts and keep the directory private unless selected", async t => {
  const home = await directory(t), cwd = await directory(t);
  const call = (...args) => execute(process.execPath, [mainModule, "on", ...args], { cwd, env: { ...process.env, FABRIC_HOME: home } });
  const preview = async (...args) => {
    const { stdout } = await call(...args, "--dry-run", "--json", "--", "echo", "secret");
    assert.doesNotMatch(stdout, /secret/);
    return JSON.parse(stdout);
  };
  const stock = await preview("linux", "arm", "--cpus", "3");
  assert.deepEqual(stock.files, []);
  assert.equal(stock.requested.cpus, 3);
  assert.equal(stock.mode, "fleet");
  assert.match(stock.reason, /arm64/);
  await assert.rejects(preview("arm", "--cpus", "1", "host=linux"), /unexpected argument|positional/i);
  assert.equal((await preview("native", "--project", ".")).files[0].mode, "copy");
  assert.equal((await preview("native", "--project", ".", "--live")).files[0].mode, "rw");
  assert.equal((await preview("macos,arm", "--workspace", "build")).mode, "workspace");
  assert.equal((await preview("cuda", "--workspace", "train", "--image", "demo:local")).image, "demo:local");
  await assert.rejects(preview("cuda"), /approved host workspace/);
  await assert.rejects(preview("macos"), /approved host workspace/);
  await assert.rejects(preview("cuda", "--workspace", "train", "--image", "--privileged"), /image|argument/i);
  await assert.rejects(preview("arm", "--platform", "linux/amd64", "--image", "demo:local"), /conflict/);
  assert.deepEqual(await readdir(home), []);
  await writeFile(join(cwd, "fabric.ts"), 'export const project = { placement: { requires: ["arm", "host=linux"] } };');
  await using client = createFabric({ home, project: cwd });
  assert.match((await client.plan("echo", [], { placement: "project" })).reason, /arm64, host=linux/);
  assert.equal((await client.plan("echo")).mode, "local");
  assert.match((await client.plan("echo", [], { placement: "fleet", requires: ["arm"] })).reason, /arm64/);
  await writeFile(join(cwd, "fabric.ts"), 'export const project = { placement: { requires: ["cuda"] } };');
  await assert.rejects(client.plan("echo", [], { placement: "project" }), /approved host workspace/);
});

test("workspace selection executes once on the requested OS, never on mismatch or an absent CUDA device", { skip: built }, async t => {
  const cwd = await directory(t);
  await using fleet = await startLoopbackFleet(t.signal, ["--workspace", "app=" + cwd]);
  const run = (...args) => fleet.run(["on", ...args]);
  const command = ["--workspace", "app", "--", "/bin/sh", "-c", 'printf "%s" "$1" >> hit; uname -s', "sh", "a; echo b"];
  await assert.rejects(run(other, ...command), /No available workspace/);
  if (host === "macos") await assert.rejects(run("cuda", ...command), /No available workspace matches cuda/);
  assert.deepEqual(await readdir(cwd), []);
  const result = await run(host, arch, "--workspace", "missing", ...command);
  assert.equal(JSON.parse((await fleet.run(["ps", "--json"])).stdout)[0].mode, "workspace");
  assert.equal(result.stdout.trim(), host === "macos" ? "Darwin" : "Linux");
  assert.equal(await readFile(join(cwd, "hit"), "utf8"), "a; echo b");
  await assert.rejects(run(host, "--workspace", "app", "--", "sh", "-c", "exit 7"), { code: 7 });
});

test("CUDA probes the local image before granting workspace access and never retries the payload", {
  skip: built || (process.platform !== "linux" && "needs Linux"),
}, async t => {
  const cwd = await directory(t), bin = await directory(t);
  const log = join(bin, "calls");
  await writeFile(join(bin, "docker"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args.includes("missing:local")) process.exit(1);
if (!args.includes("--read-only")) process.exit(7);
`, { mode: 0o700 });
  const path = process.env.PATH;
  const start = async () => {
    process.env.PATH = bin + ":" + path;
    try { return await startLoopbackFleet(t.signal, ["--workspace", "train=" + cwd]); }
    finally { process.env.PATH = path; }
  };
  await using fleet = await start();
  const run = image => fleet.run(["on", "cuda", "--workspace", "train", "--image", image, "--", "python3", "a; echo b"]);
  await assert.rejects(run("missing:local"), /No usable CUDA device/);
  await assert.rejects(run("train:local"), { code: 7 });
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(s => JSON.parse(s));
  assert.equal(calls.length, 3);
  for (const args of calls) {
    for (const flag of ["--pull=never", "--network=none", "--device=nvidia.com/gpu=0", "--rm"]) assert.ok(args.includes(flag));
    assert.equal(args[args.indexOf("--user") + 1], process.getuid() + ":" + process.getgid());
  }
  for (const probe of calls.slice(0, 2)) {
    assert.ok(probe.includes("--read-only"));
    assert.ok(!probe.includes("--mount"));
    assert.match(probe.at(-1), /cuDeviceGetCount/);
  }
  const payload = calls[2];
  assert.equal(payload[payload.indexOf("--mount") + 1], "type=bind,src=" + cwd + ",dst=/workspace");
  assert.deepEqual(payload.slice(-4), ["--entrypoint", "python3", "train:local", "a; echo b"]);
});

test("a matching native guest reports its real Linux architecture and an unmatched host never receives the project", {
  skip: built || (!native.available && native.reason),
}, async t => {
  const cwd = await directory(t);
  await using fleet = await startLoopbackFleet(t.signal, ["--work-disk-mib", "256"]);
  const args = ["--project", cwd, "--", "sh", "-ec", "uname -sm; echo ok > hit"];
  await assert.rejects(fleet.run(["on", arch, "host=" + other, ...args]), /No ready guest provider matches/);
  assert.deepEqual(await readdir(cwd), []);
  const result = await fleet.run(["on", arch, "host=" + host, ...args]);
  assert.equal(result.stdout.trim(), arch === "arm" ? "Linux aarch64" : "Linux x86_64");
  // The guest ran on a copy of the project, so its write stayed there. --live shares the directory itself.
  assert.deepEqual(await readdir(cwd), []);
  await fleet.run(["on", arch, "host=" + host, "--live", ...args]);
  assert.equal(await readFile(join(cwd, "hit"), "utf8"), "ok\n");
  assert.match(result.stderr, /native-vm/);
});
