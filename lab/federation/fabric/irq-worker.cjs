// Wasm wait queues are local to a V8 process. The sending host sets the IRQ
// bit in coherent memory, but only this host can wake its blocked vCPU.
const { workerData } = require("node:worker_threads");
const { buffer, slots, irqWord0 } = workerData;
const words = new Int32Array(buffer);
const pending = new Set(slots);
const addresses = irqWord0 ? [irqWord0] : [];
setInterval(() => {
  for (const slot of pending) {
    const address = Atomics.load(words, slot / 4) >>> 0;
    if (address) {
      addresses.push(address);
      pending.delete(slot);
    }
  }
  for (const address of addresses) {
    const index = address / 4;
    if (Atomics.load(words, index)) Atomics.notify(words, index);
  }
}, 2);
