import "./private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { registerMemoryBanks } from "../third_party/unkernel/js/core/guest-memory.ts";
import { copySnapshotMemory, restoreSnapshotMemory, encodeSnapshot, decodeSnapshot, sentSnapshot, receivedSnapshot } from "../third_party/unkernel/js/core/snapshot.ts";
import { Profiler } from "../third_party/unkernel/js/core/profile.ts";
import { Virtqueue } from "../third_party/unkernel/js/core/virtio.ts";
import { UsbDevice, USB_XFER_BULK, USB_XFER_SIZE } from "../third_party/unkernel/js/core/usb.ts";

const page = 65536;
function allocate(...pages) {
  return registerMemoryBanks(pages.map(n => new WebAssembly.Memory({
    address: "i64", initial: BigInt(n), maximum: BigInt(n), shared: true,
  })));
}

test("a sparse snapshot restores the last page of a guest larger than 16 GiB", () => {
  const ram = allocate(262144, 1);
  const high = 16 * 2 ** 30;
  const bits = ram.byteLength / 4096;
  const free = new Uint8Array(bits / 8).fill(255);
  free[0] &= ~1;
  free[free.length - 1] &= 0x7f;
  ram.write(0, Uint8Array.of(1));
  ram.write(high + page - 1, Uint8Array.of(7));
  ram.write(high, Uint8Array.of(42));
  const saved = copySnapshotMemory(ram, free, bits);
  assert.equal(saved.freeBytes, ram.byteLength - 8192);
  const posted = sentSnapshot({ ...saved, version: 1, input: new Uint8Array(), disks: [], devices: {} });
  const received = receivedSnapshot(structuredClone(posted));
  assert.equal(received.memory.byteLength, ram.byteLength);
  const bytes = encodeSnapshot(received);
  assert.ok(bytes.length < page * 3);
  ram.write(0, Uint8Array.of(99));
  ram.write(high + page - 1, Uint8Array.of(99));
  restoreSnapshotMemory(ram, decodeSnapshot(bytes).memory, page);
  assert.equal(ram.read(0, 1)[0], 1);
  assert.equal(ram.read(high + page - 1, 1)[0], 7);
  assert.equal(ram.read(high, 1)[0], 0);
});

test("virtqueue reads a descriptor across a bank and copies payloads across another", () => {
  const ram = allocate(1, 1, 1);
  const desc = page - 8, avail = 128, used = page + 256, data = 2 * page - 2;
  const payload = Uint8Array.of(1, 2, 3, 4);
  ram.write(data, payload);
  ram.updateData(desc, 32, view => {
    view.setBigUint64(0, BigInt(data), true);
    view.setUint32(8, 4, true);
    view.setUint16(12, 1, true);
    view.setUint16(14, 1, true);
    view.setBigUint64(16, BigInt(data), true);
    view.setUint32(24, 4, true);
    view.setUint16(28, 2, true);
  });
  ram.updateData(avail + 2, 2, v => v.setUint16(0, 1, true));
  const queue = new Virtqueue(0, 2, desc, avail, used, () => ram.banks[0], () => {});
  const chain = queue.pop();
  assert.deepEqual(queue.read(chain), payload);
  assert.equal(queue.write(chain, payload.reverse()), 4);
  queue.push(chain, 4);
  assert.deepEqual(ram.read(data, 4), payload);
  assert.equal(ram.data(used + 2, 2).getUint16(0, true), 1);
  assert.equal(ram.data(used + 8, 4).getUint32(0, true), 4);
});

test("USB submits, scatters and reaps using physical addresses on different banks", () => {
  const ram = allocate(1, 1, 1);
  const usb = new UsbDevice({ ports: 1, memory: () => ram.banks[0], raise() {} });
  const request = page - 16, data = 2 * page - 1;
  let outbound;
  usb.end = { submit(xfer) { outbound = xfer.data; return 0; } };
  usb.setPort(0, true, "high");
  const calls = usb.imports();
  ram.updateData(request, USB_XFER_SIZE + 16, v => {
    v.setUint32(0, 17, true);
    v.setUint8(6, USB_XFER_BULK);
    v.setUint32(8, 3, true);
    v.setUint32(12, 1, true);
    v.setBigUint64(USB_XFER_SIZE, BigInt(data), true);
    v.setUint32(USB_XFER_SIZE + 8, 3, true);
  });
  const payload = Uint8Array.of(3, 5, 8);
  ram.write(data, payload);
  assert.equal(calls.wasm_driver_usb_submit(BigInt(request)), 0);
  assert.deepEqual(outbound, payload);
  usb.complete({ id: 17, actual: 3, status: 0, data: payload.reverse() });
  assert.equal(calls.wasm_driver_usb_reap(BigInt(page - 4), 1), 1);
  assert.equal(ram.data(page - 4, 4).getUint32(0, true), 17);
  assert.equal(ram.data(page + 4, 4).getUint32(0, true), 3);
  assert.deepEqual(ram.read(data, 3), payload);
});

test("profiling drains an instruction sample in a second memory bank", () => {
  const ram = allocate(1, 1);
  const header = page - 16, ring = header + 64;
  ram.updateData(header, 56, v => {
    for (const [field, value] of [[0, 2], [16, 1], [20, 2], [24, 64], [28, 192], [32, 64]]) {
      v.setUint32(field, value, true);
    }
  });
  const profiler = new Profiler({ hz: 0 });
  const kernel = { memory: ram.banks[0], sharedMemory: true, cpus: 1,
    exports: { kw_prof: new WebAssembly.Global({ value: "i64" }, BigInt(header)) }, log() {} };
  assert.equal(profiler.attach(kernel), true);
  try {
    ram.updateData(ring + 64, 64, v => {
      v.setBigUint64(0, 0x1234n, true);
      v.setUint8(34, 4);
    });
    ram.updateData(ring, 4, v => v.setUint32(0, 1, true));
    assert.equal(profiler.report().totals.insns, 1);
    assert.equal(ram.data(ring + 32, 4).getUint32(0, true), 1);
  } finally {
    profiler.stop();
  }
});
