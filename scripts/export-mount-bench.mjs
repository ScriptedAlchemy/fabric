// Linux KVM: npm run build, then node scripts/export-mount-bench.mjs from the checkout.
// For two hosts, enroll a runner and publish a scratch directory from the seed.
// Pass the seed's FABRIC_HOME, its backing directory and the runner's provider ID.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { diskBacking } from "@fabric/guest/disk-backing";
import { runNativeJob } from "@fabric/guest/native-job";
import { mainModule, nativeOptions } from "../packages/cli/src/build-dir.ts";

const execute = promisify(execFile);
const { values } = parseArgs({
  options: {
    rounds: { type: "string", default: "5" },
    mode: { type: "string", default: "all" },
    directory: { type: "string", default: "." },
    "runner-id": { type: "string" },
    "export-name": { type: "string", default: "mount-bench" },
    "runner-ssh": { type: "string" },
    wasm: { type: "boolean", default: false },
  },
});
const rounds = Number(values.rounds);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
assert.ok(["all", "small", "stat"].includes(values.mode));
const externalRunner = values["runner-id"];
const exportName = values["export-name"];
const runnerSsh = values["runner-ssh"];
assert.ok(!externalRunner || (process.env.FABRIC_HOME && runnerSsh), "Set FABRIC_HOME and --runner-ssh for a cross-host run");
assert.equal(process.platform, "linux");
assert.ok(!values.wasm || process.arch === "arm64", "The Wasm guest needs an ARM64 benchmark binary");
const benchRoot = resolve(values.directory);
const destination = await diskBacking(benchRoot);
if (destination.kind !== "disk") throw new Error(`The export directory must be on a local disk. ${destination.why}.`);
const stage = await mkdtemp(join(benchRoot, ".mount-bench-"));
const backing = externalRunner ? benchRoot : join(stage, "backing");
const env = { ...process.env, FABRIC_HOME: externalRunner ? process.env.FABRIC_HOME : join(stage, "provider") };
const prefix = stage.slice(stage.lastIndexOf("-") + 1);
const subdir = `rounds-${prefix}`;
const fixture = join(backing, subdir);
const command = `/work/${subdir}/bench`;
const cwd = `/work/${subdir}`;
const blockBytes = 1024 * 1024;
const input = Buffer.alloc(1024, 97);
const children = [];

async function digest(path) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

function expectedBulkDigest() {
  const hash = createHash("sha256");
  const block = Buffer.alloc(blockBytes);
  for (let index = 0; index < 256; index++) hash.update(block.fill(index));
  return hash.digest("hex");
}

function call(...args) {
  return execute(process.execPath, [mainModule, ...args], { env });
}

async function start(args, match) {
  const child = spawn(process.execPath, [mainModule, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  void closed.catch(() => {});
  children.push({ child, closed });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const lines = createInterface({ input: child.stdout });
  const ready = (async () => {
    for await (const line of lines) {
      const found = match.exec(line);
      if (found) return found;
    }
    const [code, signal] = await closed;
    throw new Error(`${args[0]} closed with ${code ?? signal}: ${errors}`);
  })();
  try { return await ready; }
  finally { lines.close(); child.stdout.resume(); }
}

async function snapshot() {
  const command = "hostname && uptime && nproc && ps -eo pid,user,comm,stat,pcpu,pmem --sort=-pcpu | head -21";
  const local = await execute("sh", ["-c", command]);
  const remote = runnerSsh && await execute("ssh", ["-o", "BatchMode=yes", "--", runnerSsh, command]);
  return [local.stdout.trim(), ...(remote ? [remote.stdout.trim()] : [])];
}

async function run(lane, mode, runner) {
  if (lane === "qemu") {
    const outcome = await runNativeJob(command, [cwd, mode], {
      ...nativeOptions, cpus: 2, memoryMiB: 1536, mounts: [{ host: backing, guest: "/work" }],
    });
    assert.equal(outcome.hypervisor, "kvm");
    return outcome;
  }
  const job = join(stage, "job.jsonl");
  const wasm = lane === "wasm";
  const backend = wasm ? "wasm" : "native-vm";
  await writeFile(job, JSON.stringify({
    isolation: "guest", command, args: [cwd, mode], backend, cpus: wasm ? 1 : 2,
    memoryMiB: wasm ? 256 : 1536, where: { kind: "provider", id: runner },
    mounts: [{ export: exportName, at: "/work", mode: "rw" }],
  }) + "\n");
  const result = await call("batch", job, "--deadline", "2m", "--json");
  const [row, summary] = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(summary.done, 1);
  assert.equal(summary.failed, 0);
  assert.equal(row.provider.id, runner);
  const outcome = row.outcome;
  assert.equal(outcome.status, "done", result.stdout);
  assert.equal(outcome.receipt.backend.kind, backend);
  if (lane === "rdma") assert.equal(outcome.receipt.transfers.find(value => value.kind === "mount")?.protocol, "rdma");
  return outcome;
}

async function arm(round, lane, mode, runner, bulkDigest) {
  const before = await snapshot();
  const start = performance.now();
  let outcome;
  try {
    outcome = await run(lane, mode, runner);
  } catch (error) {
    console.log(JSON.stringify({ round, lane, before, after: await snapshot(), verified: false, error: String(error) }));
    throw error;
  }
  const wallMs = performance.now() - start;
  const after = await snapshot();
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  const metrics = {};
  for (const line of outcome.stdout.toString().trim().split("\n")) {
    const [name, ...fields] = line.split(" ");
    const [median, min, max, count] = fields.map(Number);
    assert.ok(Number.isSafeInteger(median) && min > 0 && min <= median && median <= max);
    assert.equal(count, name.includes("256MiB") ? 1 : mode === "stat" ? 11 : 101);
    metrics[name] = { median, min, max, count };
  }
  const names = ["statNs"];
  if (mode !== "stat") names.push("read1KiBNs", "write1KiBNs");
  if (mode === "all") names.push("write256MiBNs", "read256MiBNs");
  assert.deepEqual(Object.keys(metrics), names);
  if (mode !== "stat") {
    for (let i = 0; i < 101; i++) {
      const path = join(fixture, `small-${i}`);
      assert.deepEqual(await readFile(path), input);
      await rm(path);
    }
  }
  if (mode === "all") {
    const path = join(fixture, "bulk");
    assert.equal(await digest(path), bulkDigest);
    await rm(path);
  }
  const image = outcome.imageDigest ?? outcome.receipt.backend.nativeLinuxImage ?? outcome.receipt.backend.wasmKernel;
  assert.match(image, /^[a-f0-9]{64}$/);
  console.log(JSON.stringify({ round, lane, before, after, wallMs, image, metrics, receipt: outcome.receipt, verified: true }));
}

try {
  await mkdir(fixture, { recursive: true });
  const program = fileURLToPath(new URL("export-mount-bench.c", import.meta.url));
  await execute("cc", ["-O2", "-static", "-Wall", "-Wextra", "-Werror", program, "-o", join(fixture, "bench")]);
  await writeFile(join(fixture, "input"), input);
  let runner = externalRunner;
  if (!runner) {
    [, runner] = await start(["up", "--name", "mount-bench", "--listen", "127.0.0.1:0", "--no-announce"], / (SHA256:[a-f0-9]{64}) at https:\/\//);
    await start(["share", backing, "--as", exportName, "--ttl", "1h"], /^Mount grants are issued to /);
  }
  const bulkDigest = values.mode === "all" ? expectedBulkDigest() : undefined;
  console.log(JSON.stringify({ host: hostname(), cpus: availableParallelism(), rounds, mode: values.mode, bulkDigest }));
  for (let round = 1; round <= rounds; round++) {
    await arm(round, "qemu", values.mode, runner, bulkDigest);
    await arm(round, externalRunner ? "rdma" : "own-export", values.mode, runner, bulkDigest);
  }
  if (values.wasm) await arm(1, "wasm", "small", runner);
} finally {
  for (const { child, closed } of children.reverse()) {
    child.kill();
    await closed.catch(() => {});
  }
  if (externalRunner) await rm(fixture, { recursive: true, force: true });
  await rm(stage, { recursive: true, force: true });
}
