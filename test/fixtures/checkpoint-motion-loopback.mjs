#!/usr/bin/env node
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const [snapshot, kernel] = process.argv.slice(2);
const script = fileURLToPath(new URL("../../demos/fabric/checkpoint-motion.mjs", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "fabric-motion-loopback-"));
const staged = join(directory, "guest.snap");
try {
  const start = performance.now();
  await copyFile(snapshot, staged);
  const copyMs = performance.now() - start;
  const { stdout } = await promisify(execFile)(process.execPath, [script, "--restore", staged, kernel, "--report-host"]);
  process.stdout.write(JSON.stringify({ ...JSON.parse(stdout), copyMs }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
