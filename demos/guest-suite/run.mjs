import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { runNativeJob } from "@fabric/guest";

const [archive, cpuArg, memoryArg, timeoutArg, cwd, command, ...args] = process.argv.slice(2);
const [cpus, memoryMiB, timeoutMs] = [cpuArg, memoryArg, timeoutArg].map(Number);
if (!archive || !cwd?.startsWith("/") || !command ||
    ![cpus, memoryMiB, timeoutMs].every(value => Number.isSafeInteger(value) && value > 0) ||
    timeoutMs > 2_147_483_647) {
  throw new Error("Usage: node run.mjs ROOT.tar CPUS MEMORY_MIB TIMEOUT_MS /WORKDIR COMMAND [ARG ...]");
}

const path = await realpath(archive);
if (!(await stat(path)).isFile()) throw new Error("ROOT.tar must be a regular file");
const script = await readFile(new URL("./run-in-root.sh", import.meta.url), "utf8");
const controller = new AbortController();
for (const event of ["SIGINT", "SIGTERM"]) {
  process.once(event, () => controller.abort(new Error(`Interrupted by ${event}`)));
}

const start = performance.now();
const result = await runNativeJob("sh", ["-ec", script, "guest-suite", `/input/${basename(path)}`, cwd, command, ...args], {
  cpus, memoryMiB, timeoutMs,
  signal: controller.signal,
  mounts: [{ host: dirname(path), guest: "/input", readOnly: true }],
  maxOutputBytes: 0,
  onStdout: chunk => process.stdout.write(chunk),
  onStderr: chunk => process.stderr.write(chunk),
});
console.error(JSON.stringify({
  kind: "native-job", elapsedMs: performance.now() - start, bootMs: result.bootMs, runMs: result.runMs,
  exitCode: result.exitCode, signal: result.signal, imageDigest: result.imageDigest, cpus, memoryMiB,
}));
process.exitCode = result.exitCode ?? 1;
