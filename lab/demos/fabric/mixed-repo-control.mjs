// BUILD_DISK=image MF_FIXTURE=fixture node lab/demos/fabric/mixed-repo-control.mjs guest kernel.wasm [manifest]
// MF_FIXTURE=fixture node lab/demos/fabric/mixed-repo-control.mjs native /absolute/read-only/root
// Use rust/mf on independent guests to prepare each job, wait for GO on stdin, then run.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { createInterface } from "node:readline/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../federation/node.mjs";
import { checkWork } from "./local-pair.mjs";
import { runMixedRepoWork, prepareMixedRepoJob } from "./mixed-repo-work.mjs";

const [mode, source, manifest = "dist/node/mf-manifest.json"] = process.argv.slice(2);
const fixturePath = process.env.MF_FIXTURE;
assert.ok(fixturePath && source, "Set MF_FIXTURE and specify guest <kernel> or native <mounted-root>");

function nativeShell(command, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-ec", command], { stdio: ["pipe", "pipe", "pipe"] });
    const stdout = [], stderr = [];
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0) resolve(Buffer.concat(stdout).toString().trim());
      else reject(new Error(`shell exited ${code}: ${Buffer.concat(stderr)}`));
    });
    child.stdin.on("error", error => { if (error.code !== "EPIPE") reject(error); });
    child.stdin.end(input);
  });
}

async function measureLocal(sh, options) {
  const digests = new Map();
  const measure = async (phase, command, { work = phase } = {}) => {
    const start = performance.now();
    const digest = (await sh(command)).split("\n").at(-1);
    const seconds = (performance.now() - start) / 1000;
    checkWork(digests, phase, work, digest);
    return { phase, work, digest, seconds };
  };
  return runMixedRepoWork({ sh, measure }, { fixturePath, ...options });
}

if (["guest", "rust", "mf"].includes(mode)) {
  if (mode !== "mf") assert.ok(process.env.BUILD_DISK, "Set BUILD_DISK to the prepared Rspack image");
  const cpus = Number(process.env.LOCAL_CPUS ?? 20);
  const memoryMiB = Number(process.env.LOCAL_MEMORY_MIB ?? 16384);
  const kernel = new Uint8Array(await readFile(source));
  const machine = await loadNodeRemote(pathToFileURL(resolve(manifest)), "machine");
  const vm = await machine.boot({ kernel, cpus, memoryMiB, jit: true,
    disks: mode === "mf" ? [] : [{ kind: "file", path: process.env.BUILD_DISK, readOnly: true }] });
  let result;
  try {
    const sh = async (command, input) => {
      const answer = await vm.exec("sh", ["-ec", command], { input, timeout: 600_000 });
      assert.equal(answer.exitCode, 0, answer.stderr);
      return answer.stdout.trim();
    };
    const online = await sh("cat /sys/devices/system/cpu/online");
    const nodes = await sh("cat /sys/devices/system/node/online");
    const memoryKiB = Number(await sh("awk '/^MemTotal:/{print $2}' /proc/meminfo"));
    assert.equal(online, cpus === 1 ? "0" : `0-${cpus - 1}`);
    assert.equal(nodes, "0");
    assert.equal(vm.stats().jit.enabled, true);
    result = { guest: { cpus, online, nodes, memoryMiB, memoryKiB, jit: true },
      kernel: { sha256: createHash("sha256").update(kernel).digest("hex") } };
    if (mode === "guest") Object.assign(result, await measureLocal(sh));
    else {
      if (mode === "mf") {
        const tools = await readFile(process.env.MIXED_TAR_TOOLS);
        await sh("mount -t tmpfs tmpfs /tmp && mkdir -p /tmp/mixed-gnu/bin && cd /tmp/mixed-gnu && tar xf -", tools);
        await sh(`cd /tmp/mixed-gnu
cat >bin/tar <<'SH'
#!/bin/sh
exec /tmp/mixed-gnu/lib/ld-linux-aarch64.so.1 --library-path /tmp/mixed-gnu/lib/aarch64-linux-gnu /tmp/mixed-gnu/usr/bin/tar "$@"
SH
chmod +x bin/tar
echo '241a4105e9efc361cbb54aa314b7449540f85bd1d97637b4db2dae6191033dc5  usr/bin/tar' | sha256sum -c -
bin/tar --version`);
      }
      const shell = mode === "mf" ? (c, input) => sh("export PATH=/tmp/mixed-gnu/bin:$PATH\n" + c, input) : sh;
      const task = await prepareMixedRepoJob(shell, mode, { fixturePath, nativeRoot: mode === "mf" ? "/" : undefined });
      const lines = createInterface({ input: process.stdin, terminal: false });
      try {
        const command = lines[Symbol.asyncIterator]().next();
        console.log("MIXED_READY");
        assert.equal((await command).value, "GO", "expected coordinator launch barrier");
        const digest = (await shell(task.command)).split("\n").at(-1);
        console.log("MIXED_FINISHED");
        Object.assign(result, await task.verify(digest));
      } finally { lines.close(); await task.cleanup(); }
    }
  } finally { await vm.stop(); }
  console.log(JSON.stringify(result));
} else if (mode === "native") {
  assert.ok(isAbsolute(source) && resolve(source) !== "/", "Provide an independently mounted build root");
  const result = await measureLocal(nativeShell, { nativeRoot: resolve(source) });
  console.log(JSON.stringify({ host: { cpus: availableParallelism(), arch: process.arch }, ...result }));
} else {
  throw new Error("Choose guest, native, rust or mf");
}
