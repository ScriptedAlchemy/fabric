import assert from "node:assert/strict";
import test from "node:test";
import { bundle } from "../third_party/unkernel/kernel/tools/bundle.mjs";
import { CpuOnlineError, onlineCpu, onlineCpusCmdline } from "../federation/fabric/cpu-online.mjs";
import { parseGuestProbe } from "../federation/fabric/kernel-info.mjs";
import { placement } from "../federation/fabric/run.mjs";

const emptyWasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
const kernel = bundle(emptyWasm, Buffer.alloc(0), { cmdline: "console=hvc0 rdinit=/init quiet" }).bytes;

test("omitting onlineCpus leaves the boot's command line alone", () => {
  assert.equal(onlineCpusCmdline({ cpus: 4 }, kernel), undefined);
  assert.equal(onlineCpusCmdline({ cpus: 4, cmdline: "x" }, kernel), undefined);
});

test("onlineCpus appends maxcpus= to the bundled or the caller's command line", () => {
  assert.equal(onlineCpusCmdline({ cpus: 4, onlineCpus: 2 }, kernel), "console=hvc0 rdinit=/init quiet maxcpus=2");
  assert.equal(onlineCpusCmdline({ cpus: 4, onlineCpus: 2 }, new WebAssembly.Module(kernel)), "console=hvc0 rdinit=/init quiet maxcpus=2");
  assert.equal(onlineCpusCmdline({ cpus: 4, onlineCpus: 4, cmdline: "console=hvc0" }, kernel), "console=hvc0 maxcpus=4");
  assert.throws(() => onlineCpusCmdline({ cpus: 4, onlineCpus: 1 }, bundle(emptyWasm, Buffer.alloc(0)).bytes), /bundles none/);
});

test("onlineCpus must be 1..cpus on a fresh boot", () => {
  for (const onlineCpus of [0, 5, 1.5, -1, "2", null]) {
    assert.throws(() => onlineCpusCmdline({ cpus: 4, onlineCpus }, kernel), RangeError, String(onlineCpus));
  }
  assert.throws(() => onlineCpusCmdline({ cpus: 4, onlineCpus: 2, restore: {} }, kernel), /snapshot keeps its online CPUs/);
});

// A guest whose shell answers the trigger script like busybox does.
function fakeGuest({ trigger = true, online = "0-1", errno } = {}) {
  const calls = [];
  return {
    calls,
    exec: async (command, args) => {
      calls.push([command, ...args]);
      if (!trigger) return { exitCode: 3, stdout: "", stderr: "" };
      if (errno) return { exitCode: 4, stdout: "", stderr: `sh: write error: ${errno}\n` };
      return { exitCode: 0, stdout: `${online}\n`, stderr: "" };
    },
  };
}

test("onlineCpu resolves with what Linux reports online", async () => {
  const vm = fakeGuest({ online: "0-2" });
  assert.deepEqual(await onlineCpu(vm, 2), { cpu: 2, online: "0-2", onlineCpus: 3 });
  assert.match(vm.calls[0][2], /echo 2 > \/proc\/kw_cpu_online/);
  await assert.rejects(onlineCpu(fakeGuest({ online: "0-1" }), 3), { name: "CpuOnlineError", code: "failed" });
});

test("onlineCpu rejects with a typed error per kernel answer", async () => {
  await assert.rejects(onlineCpu(fakeGuest({ trigger: false }), 2), err =>
    err instanceof CpuOnlineError && err.code === "unsupported" && err.cpu === 2 && /--cpu-online/.test(err.message));
  await assert.rejects(onlineCpu(fakeGuest({ errno: "No such device" }), 9), { code: "not-present" });
  await assert.rejects(onlineCpu(fakeGuest({ errno: "Operation already in progress" }), 1), { code: "already-online" });
  await assert.rejects(onlineCpu(fakeGuest({ errno: "Function not implemented" }), 2), { code: "host-refused" });
  await assert.rejects(onlineCpu(fakeGuest(), -1), RangeError);
});

test("receipts report present, online and reserved CPUs", () => {
  const guest = parseGuestProbe("0-1\nMemTotal:        1800000 kB\n0-3\n");
  assert.deepEqual(guest, { online: "0-1", onlineCpus: 2, linuxMemTotalMiB: 1758, present: "0-3", presentCpus: 4, reservedCpus: 2 });
  const report = placement({ memoryMiB: 2048 }, { hostName: "h", cpus: 4, onlineCpus: 2, guest }).guest;
  assert.equal(report.requestedOnlineCpus, 2);
  assert.equal(report.presentCpus, 4);
  assert.equal(report.reservedCpus, 2);
  assert.equal(report.limitedBy, undefined);
  assert.match(placement({ memoryMiB: 2048 }, { hostName: "h", cpus: 4, guest }).guest.limitedBy, /2 of 4/);
});

test("a kernel's cpu-online marker is read from bytes or a module, by version", async () => {
  const { kernelSupportsCpuOnline } = await import("../federation/fabric/kernel-info.mjs");
  const header = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
  const section = (name, payload) => { const n = [...new TextEncoder().encode(name)]; return [0, 1 + n.length + payload.length, n.length, ...n, ...payload]; };
  const plain = new Uint8Array([...header, ...section("unkernel.smp-cpus", [0, 1, 0, 0])]);
  const marked = new Uint8Array([...plain, ...section("unkernel.cpu-online", [1, 0, 0, 0])]);
  assert.equal(kernelSupportsCpuOnline(plain), false);
  assert.equal(kernelSupportsCpuOnline(marked), true);
  assert.equal(kernelSupportsCpuOnline(new WebAssembly.Module(marked)), true);
  assert.equal(kernelSupportsCpuOnline(new WebAssembly.Module(plain)), false);
  const guarded = new Uint8Array([...plain, ...section("unkernel.cpu-online", [2, 0, 0, 0])]);
  assert.equal(kernelSupportsCpuOnline(guarded), true);
  assert.equal(kernelSupportsCpuOnline(new WebAssembly.Module(guarded), { afterRestore: true }), true);
  assert.equal(kernelSupportsCpuOnline(marked, { afterRestore: true }), false);
  assert.equal(kernelSupportsCpuOnline(plain, { afterRestore: true }), false);
  assert.equal(kernelSupportsCpuOnline(new Uint8Array([...plain, ...section("unkernel.cpu-online", [3, 0, 0, 0])])), false);
  assert.throws(() => kernelSupportsCpuOnline(new Uint8Array([...plain, ...section("unkernel.cpu-online", [1, 0])])), /Invalid CPU online marker/);
  assert.equal(kernelSupportsCpuOnline(new URL("http://x/unkernel.wasm")), false);
});
