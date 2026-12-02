import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs } from "unkernel/node";

const pageSize = 4096;
assert.equal(process.platform, "linux");
assert.equal(process.arch, "arm64", "Guest executables come from the ARM64 Bookworm image");
assert.equal(Number(execFileSync("getconf", ["PAGESIZE"])), pageSize);
assert.equal(typeof WebAssembly.MemoryMapDescriptor, "function", "Enable --experimental-wasm-memory-control");

const readOnly = (path) => ({ fs: nodeFs(path), readOnly: true });
const common = {
  "/rt/gnu": readOnly("/usr/lib/aarch64-linux-gnu"),
  "/demo": readOnly(fileURLToPath(new URL(".", import.meta.url))),
};

async function boot(mounts, memoryMiB) {
  return createKernel({ cpus: 1, worker: false, memoryMiB, shm: true, mounts: { ...common, ...mounts } });
}

function mapPage(descriptor, vm, file) {
  const memory = vm.kernel.memory;
  const views = file.views();
  assert.equal(views.length, 1);
  const [page] = views;
  assert.equal(page.buffer, memory.buffer);
  assert.equal(page.byteLength, pageSize);
  assert.equal(page.byteOffset % pageSize, 0);
  assert.equal(descriptor.map(memory, page.byteOffset), pageSize);
}

async function start(vm, args, env = {}) {
  const proc = await vm.spawn("/rt/gnu/ld-linux-aarch64.so.1", ["--library-path", "/rt/gnu", ...args], {
    pty: false, env,
  });
  const errors = new Response(proc.stderr).text();
  const stdout = Readable.fromWeb(proc.stdout)[Symbol.asyncIterator]();
  const ready = await stdout.next();
  if (ready.done) throw new Error(`Guest exited before mapping: ${await errors}`);
  assert.deepEqual([...ready.value], [82], "Expected the mapped-page readiness byte");
  return async () => {
    const input = proc.stdin.getWriter();
    await input.write("G");
    await input.close();
    let output = "";
    for await (const chunk of stdout) output += chunk.toString("ascii");
    assert.equal((await proc.ended).code, 0, await errors);
    return output;
  };
}

const python = await boot({
  "/rt/bin": readOnly("/usr/bin"),
  "/usr/lib/python3.11": readOnly("/usr/lib/python3.11"),
}, 128);
try {
  const node = await boot({ "/rt/bin": readOnly("/usr/local/bin") }, 512);
  try {
    assert.notEqual(python.kernel.memory.buffer, node.kernel.memory.buffer);
    for (const guest of [python, node]) {
      assert.equal((await guest.exec("uname", ["-m"])).stdout.trim(), "aarch64");
    }
    for (const name of ["private", "shared"]) {
      const a = await python.shm.create(name, pageSize);
      const b = await node.shm.create(name, pageSize);
      // Both exports and their fixed-size tmpfs files stay live until both guests stop.
      if (name === "shared") {
        const descriptor = new WebAssembly.MemoryMapDescriptor(pageSize);
        mapPage(descriptor, python, a);
        mapPage(descriptor, node, b);
      }

      const finishNode = await start(node, [
        "/rt/bin/node", "--jitless", "--experimental-ffi", "/demo/node-peer.mjs", name,
      ]);
      const finishPython = await start(python, [
        "/rt/bin/python3.11", "-S", "/demo/guest-owner.py", name,
      ], { PYTHONHOME: "/usr" });
      await finishNode();
      const observed = (await finishPython()).trim();
      const expected = name === "shared" ? "20 40 30 40" : "10 20 30 40";
      assert.equal(observed, expected);
      const nodeWords = [...new Uint32Array(b.readSync(0, 16).buffer)];
      assert.deepEqual(nodeWords, name === "shared" ? [20, 40, 30, 40] : [0, 0, 0, 0]);
      console.log(`${name}: Python guest read [${observed}], Node guest page [${nodeWords}]`);
    }
  } finally {
    await node.stop();
  }
} finally {
  await python.stop();
}
