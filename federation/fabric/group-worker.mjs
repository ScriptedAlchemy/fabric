import { parentPort, workerData } from "node:worker_threads";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { joinGroup } from "./group.mjs";

const pending = new Map(), controller = new AbortController();
let nextId = 0;
parentPort.on("message", ({ id, value, error, abort }) => {
  if (abort) {
    controller.abort();
    for (const job of pending.values()) job.reject(controller.signal.reason);
    pending.clear();
    return;
  }
  const job = pending.get(id);
  if (!job) return;
  pending.delete(id);
  if (error) job.reject(new Error(error));
  else job.resolve(value);
});

async function run() {
  const { directory, members, assetBase } = workerData;
  for (const [index, member] of members.entries()) {
    const transport = member.transport;
    if (!transport.directory && transport.kind !== "unix") {
      transport.directory = join(directory, String(index));
      await mkdir(transport.directory, { mode: 0o700 });
    }
    transport.exchange = (channel, coordinates) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      parentPort.postMessage({ id, index, channel, coordinates });
    });
  }
  return joinGroup({ transport: { kind: "unix", directory }, members, assetBase }, controller.signal);
}
run().then(result => parentPort.postMessage({ result }), error => parentPort.postMessage({ error: error.message }))
  .finally(() => parentPort.close());
