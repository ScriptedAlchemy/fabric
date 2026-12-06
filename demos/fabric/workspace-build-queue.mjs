import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  tracedecay: { type: "boolean" }, sentry: { type: "boolean" }, cpus: { type: "string", default: "1" },
} });
const [count, phase = "cold"] = positionals;
assert.ok(positionals.length <= 2 && /^[1-8]$/.test(count) && ["cold", "warm", "clean"].includes(phase),
  "Usage: node demos/fabric/workspace-build-queue.mjs <jobs-per-kind> [cold|warm|clean] [--cpus N] [--tracedecay] [--sentry]");
const jobsPerKind = Number(count);
const kinds = values.tracedecay ? ["rust", "t3", "trace"] : ["rust", "t3"];
const launchOrder = Array.from({ length: jobsPerKind }, (_, index) => kinds.map(kind => `${kind}-${index + 1}`)).flat();
if (values.sentry) launchOrder.unshift("sentry-1");
const expected = new Set(launchOrder);
const commands = launchOrder.flatMap(id => [
  `cd /workspace/${id}`,
  `printf 'FABRIC_JOB_START %s %s %s\\n' '${id}' "$(hostname)" "$(cat /proc/sys/kernel/random/boot_id)" && exec node /runner/worktree-job.mjs ${id.split("-")[0]} ${id} ${phase} &`,
]);
commands.push("wait", "");

const fabric = fileURLToPath(new URL("../../node_modules/.bin/fabric", import.meta.url));
const startedAt = performance.now();
const child = spawn(fabric, ["shell", "--cpus", values.cpus], { stdio: ["pipe", "pipe", "inherit"] });
const exited = once(child, "close");
exited.catch(() => {});
const stop = () => child.kill();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
let inputError;
child.stdin.on("error", error => { inputError = error; });
child.stdin.end(commands.join("\n"));

const starts = new Map();
const receipts = new Map();
const proofs = new Map();
const elapsed = () => Math.round(performance.now() - startedAt);
try {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.startsWith("FABRIC_JOB_START ")) {
      const [, id, host, bootId] = line.split(" ");
      assert.ok(expected.has(id) && !starts.has(id) && /^[\w.-]+$/.test(host) && /^[\da-f-]{36}$/.test(bootId),
        `Invalid start receipt: ${line}`);
      starts.set(id, { host, bootId, startedMs: elapsed() });
      continue;
    }
    const receipt = JSON.parse(line);
    const id = receipt.id;
    assert.ok(starts.has(id) && !receipts.has(id), `Unexpected completion for ${id}`);
    if (phase === "clean") {
      assert.equal(receipt.removed, true, `worktree ${id} still exists`);
      proofs.set(id, "removed");
    } else {
      assert.equal(receipt.kind, id.split("-")[0]);
      assert.equal(receipt.phase, phase);
      assert.ok(Number.isFinite(receipt.wallMs) && receipt.wallMs >= 0, `Invalid run time for ${id}`);
      const proof = receipt.kind !== "t3" ? receipt.sha256 : receipt.output?.find(line => line.startsWith("T3_OK "));
      assert.match(proof ?? "", receipt.kind !== "t3" ? /^[a-f0-9]{64}$/ : /^T3_OK \S+ 60\/60 [a-f0-9]{64}$/,
        `Missing verified output for ${id}`);
      proofs.set(id, proof);
    }
    receipts.set(id, { ...receipt, ...starts.get(id), completedMs: elapsed() });
    process.stderr.write(`${JSON.stringify({ type: "worktree-complete", phase, id, ...starts.get(id), completedMs: receipts.get(id).completedMs })}\n`);
  }
  const [status, signal] = await exited;
  assert.equal(status, 0, `Workspace shell exited with ${status ?? signal}`);
  if (inputError) throw inputError;
  assert.equal(receipts.size, expected.size, `Workspace shell completed ${receipts.size} of ${expected.size} jobs`);
  const sha256 = createHash("sha256").update(JSON.stringify(launchOrder.map(id => [id, proofs.get(id)]))).digest("hex");
  console.log(JSON.stringify({
    phase, jobsPerKind, wallMs: elapsed(), launchOrder, startOrder: [...starts.keys()], completionOrder: [...receipts.keys()],
    jobs: launchOrder.map(id => receipts.get(id)), sha256,
  }));
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  if (child.exitCode === null && child.signalCode === null) stop();
  await exited.catch(() => {});
}
