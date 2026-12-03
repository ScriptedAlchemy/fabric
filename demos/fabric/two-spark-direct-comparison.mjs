// One endpoint for scripts/fabric-launch.mjs. Both transports compile the same
// Rspack source from a read-only guest disk, with all build output on tmpfs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { ClusterFileDisk } from "../../federation/cluster-disk.mjs";
import { nodeRemotes } from "../../federation/node-remotes.mjs";
import { checkSparkGuest, sparkTrialShape } from "./spark-cpus.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
const spec = JSON.parse(Buffer.from(encoded, "base64"));
const { cpus, primaryCpus } = sparkTrialShape(spec);
const entry = pathToFileURL(resolve(spec.manifest)).href;
const runtime = createInstance({ name: `rust_${role}`, plugins: [nodeRemotes()], remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const machine = await runtime.loadRemote("unkernel_remote/machine");
const transport = { ...spec.transport, exchange: stdioExchange() };
const kernel = await readFile(spec.kernel);
const policy = { compression: "lz4", predictor: "off", ownership: "off", measure: true };
const log = line => console.error(line);
const report = row => console.log("RESULT " + JSON.stringify({ trial: spec.trial, role, ...row }));

function traffic(receipts) {
  assert.deepEqual(receipts.map(r => r.channel).sort(), ["control", "paging"]);
  return receipts.map(({ channel, sent, received, exitCode, log }) => {
    assert.equal(exitCode, 0);
    assert.ok(sent > 0 && received > 0);
    const direct = log.some(line => line.startsWith("RDMA direct connected "));
    assert.equal(direct, channel === "paging" && spec.transport.paging === "direct");
    return { channel, path: direct ? "pager-rdma" : "bridge-rdma", sent, received, exitCode };
  });
}

if (role === "secondary") {
  const result = await machine.join({ kernel, fabric: { transport, policy, maxMemoryMiB: 2560, log } });
  assert.equal(result.transport.paging, spec.transport.paging);
  report({ phase: "stop", paging: result.transport.paging, traffic: traffic(result.receipts) });
} else {
  assert.equal(role, "primary");
  const disk = new ClusterFileDisk(spec.disk, { readOnly: true });
  const start = performance.now();
  let vm;
  try {
    vm = await machine.boot({ kernel, cpus, memoryMiB: 2560, fabric: { transport, policy, primaryCpus, jit: true,
      numa: false, disks: [disk], bootTimeoutMs: spec.bootTimeoutMs ?? 900000, log } });
    const online = await checkSparkGuest(vm);
    const bootMs = Math.round(performance.now() - start);
    assert.equal(vm.fabric.transport.kind, "rdma");
    assert.equal(vm.fabric.transport.paging, spec.transport.paging);
    const run = async (file, args) => {
      const r = await vm.exec(file, args, { timeout: 480000 });
      assert.equal(r.exitCode, 0, r.stderr);
      return r.stdout.trim();
    };
    const setup = await run("sh", ["-ec", [
      "cat /sys/devices/system/node/online",
      "mkdir /bench", "mount -t ext4 -o ro,noload /dev/wda /bench", "mount -t tmpfs tmpfs /bench/tmp",
      "for fs in dev proc sys; do mount -o bind /$fs /bench/$fs; done",
      "chroot /bench /usr/bin/env LD_LIBRARY_PATH=/toolchain/lib /toolchain/bin/rustc -V", "sha256sum /bench/work/size.rs",
    ].join("\n")]);
    const [nodes, rustc, source] = setup.split("\n");
    assert.equal(nodes, "0");
    assert.equal(source.split(/\s+/)[0], spec.sourceSha256);
    const before = await vm.fabric.stats();
    const t = performance.now();
    await run("chroot", ["/bench", "/usr/bin/env", "LD_LIBRARY_PATH=/toolchain/lib", "/toolchain/bin/rustc", "--sysroot=/toolchain", "--edition=2021", "--crate-type=rlib", "--crate-name=rspack_size",
      "-Cdebuginfo=0", "-Ccodegen-units=1", "-Cmetadata=fabricbench", "/work/size.rs", "-o", "/tmp/librspack_size.rlib"]);
    const commandMs = Math.round(performance.now() - t);
    const after = await vm.fabric.stats();
    const digest = (await run("sha256sum", ["/bench/tmp/librspack_size.rlib"])).split(/\s+/)[0];
    assert.equal(digest, spec.expectedSha256);
    const counters = {};
    for (const endpoint of ["primary", "secondary"]) {
      assert.equal(after[endpoint].compressionNegotiated, true);
      counters[endpoint] = Object.fromEntries(["sent", "received", "invalidations", "waited", "waitNs", "wireBytesSent", "wireBytesReceived"].map(k => {
        const value = after[endpoint][k] - before[endpoint][k];
        assert.ok(Number.isSafeInteger(value) && value >= 0);
        return [k, value];
      }));
    }
    const { enabled, compiled, failed } = vm.stats().jit;
    assert.ok(enabled && compiled > 0);
    report({ phase: "compile", bootMs, commandMs, paging: vm.fabric.transport.paging, rustc, digest, counters,
      jit: { enabled, compiled, failed }, online, nodes });
  } finally {
    if (vm) {
      await vm.stop();
      report({ phase: "stop", traffic: traffic(vm.fabric.receipts) });
    }
    disk.close();
  }
}

process.stdin.destroy();
