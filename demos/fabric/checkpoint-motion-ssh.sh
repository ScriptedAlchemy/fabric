#!/bin/sh
# Use as MOTION_MOVER with Node 24 on PATH on the source and key-based SSH.
# MOTION_SSH_HOST is the SSH destination (optionally user@host).
# Set MOTION_SSH_NODE and MOTION_SSH_CHECKOUT to absolute or remote-home-relative
# paths. The checkout's build directory must contain matching kernel images.
exec node --input-type=module - "$@" <<'JS'
import { execFile } from "node:child_process";
import { posix } from "node:path";
import { promisify } from "node:util";

const [snapshot, kernel] = process.argv.slice(2);
const { MOTION_SSH_HOST: host, MOTION_SSH_NODE: node, MOTION_SSH_CHECKOUT: checkout } = process.env;
if (!snapshot || !kernel || !host || !node || !checkout) {
  throw new Error("Set MOTION_SSH_HOST, MOTION_SSH_NODE and MOTION_SSH_CHECKOUT, and pass SNAPSHOT_PATH KERNEL_PATH");
}

const execute = promisify(execFile);
const sshOptions = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
const ssh = (command, signal) => execute("ssh", ["-n", ...sshOptions, "--", host, command], { signal });
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const remotePath = (path) => posix.isAbsolute(path) ? quote(path) : '"$HOME"/' + quote(path);

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const { signal } = controller;
const directory = (await ssh("mktemp -d /tmp/fabric-motion.XXXXXXXXXX")).stdout.trim();
if (!/^\/tmp\/fabric-motion\.[a-zA-Z0-9]{10}$/.test(directory)) {
  throw new Error("SSH did not return a checkpoint staging directory");
}
const staged = posix.join(directory, "guest.snap");
let result;
try {
  const start = performance.now();
  await execute("scp", [...sshOptions, "--", snapshot, host + ":" + staged], { signal });
  const copyMs = performance.now() - start;
  const script = remotePath(posix.join(checkout, "demos/fabric/checkpoint-motion.mjs"));
  const image = remotePath(posix.join(checkout, "build", posix.basename(kernel)));
  const { stdout } = await ssh("exec " + [remotePath(node), script, "--restore", quote(staged), image, "--report-host"].join(" "), signal);
  result = { ...JSON.parse(stdout), copyMs };
} finally {
  await ssh("rm -f -- " + quote(staged) + " && rmdir -- " + quote(directory));
}
process.stdout.write(JSON.stringify(result));
JS
