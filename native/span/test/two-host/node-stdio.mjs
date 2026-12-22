import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(import.meta.url);
const identity = () => ({
  boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  parent: process.ppid,
});
const size = 8 * 1024 * 1024;

async function worker() {
  const child = spawn(process.execPath, [file, "descendant"], { stdio: ["ignore", "pipe", "inherit"] });
  await once(child.stdout, "data");
  const stop = () => {
    child.kill();
    process.exitCode = 17;
  };
  process.stdout.write(JSON.stringify(identity()) + "\n");
  let received = 0;
  for await (const chunk of process.stdin) received += chunk.length;
  if (!received) { stop(); return; }
  assert.equal(received, size);
  child.kill("SIGUSR2");
  await once(child, "exit");
  const held = setInterval(() => {}, 1000);
  const signal = once(process, "SIGUSR2");
  process.stderr.end(Buffer.alloc(size, 0x5a));
  await signal;
  clearInterval(held);
  stop();
}

async function proof() {
  const origin = identity().boot;
  const count = Number(process.argv[2] ?? 12);
  const workers = Array.from({ length: count }, () => {
    const child = spawn(process.execPath, [file, "worker"], { detached: true });
    const ready = once(child.stdout, "data").then(([data]) => JSON.parse(data));
    return { child, ready, closed: once(child, "close") };
  });
  const remote = result => result.boot !== origin || result.parent !== process.pid;
  try {
    const ready = await Promise.all(workers.map(({ ready }) => ready));
    const placed = workers.filter((_, index) => remote(ready[index]));
    assert.ok(placed.length >= 2, "at least two ordinary Node children must run on another member");

    const [cancel, finish] = placed;
    const cancelledOutput = Array.fromAsync(cancel.child.stderr);
    process.kill(-cancel.child.pid, "SIGTERM");
    assert.deepEqual(await cancel.closed, [null, "SIGTERM"]);
    assert.equal(Buffer.concat(await cancelledOutput).toString(), "descendant received SIGTERM\n");

    const drained = new Promise((resolve, reject) => finish.child.stdin.end(Buffer.alloc(size), error => {
      if (error) reject(error);
      else resolve();
    }));
    await drained;
    let output = 0;
    for await (const chunk of finish.child.stderr) {
      assert.equal(chunk[0], 0x5a);
      assert.equal(chunk.at(-1), 0x5a);
      output += chunk.length;
    }
    assert.equal(output, size);
    assert.equal(finish.child.exitCode, null, "stderr reaches EOF before the process exits");
    process.kill(-finish.child.pid, "SIGUSR2");
    assert.deepEqual(await finish.closed, [17, null]);

    for (const stdio of [["ignore", "pipe", "pipe", "ipc"], ["ignore", "ipc", "pipe"]]) {
      const ipc = fork(file, ["ipc"], { stdio });
      const reply = once(ipc, "message");
      const closed = once(ipc, "close");
      ipc.send("request");
      assert.deepEqual((await reply)[0], { boot: origin, parent: process.pid, message: "request" });
      assert.deepEqual(await closed, [0, null]);
    }
    console.log(JSON.stringify({ origin, placed: placed.length, boots: [...new Set(ready.map(result => result.boot))] }));
  } finally {
    for (const { child } of workers) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      process.kill(-child.pid, "SIGKILL");
    }
    await Promise.all(workers.map(({ closed }) => closed));
  }
}

if (process.argv[2] === "worker") await worker();
else if (process.argv[2] === "descendant") {
  const interval = setInterval(() => {}, 1000);
  process.once("SIGTERM", () => {
    process.stderr.write("descendant received SIGTERM\n", () => clearInterval(interval));
  });
  process.stdout.write("ready\n");
} else if (process.argv[2] === "ipc") {
  process.once("message", message => process.send({ ...identity(), message }, () => process.disconnect()));
} else {
  await proof();
}
