import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { joinGroup } from "./group.mjs";

const pending = new Map(), controller = new AbortController();
let nextId = 0, regionOwners;
function abortPending(reason) {
  controller.abort(reason);
  for (const job of pending.values()) job.reject(controller.signal.reason);
  pending.clear();
}
process.on("disconnect", () => abortPending(new Error("Fabric directory parent disconnected")));
process.on("message", ({ id, value, error, abort, type, options }) => {
  if (type === "start") {
    run(options).finally(() => rm(options.directory, { recursive: true, force: true }))
      .then(result => send({ result }), error => send({ error: error.message }))
      .finally(() => { if (process.connected) process.disconnect(); });
    return;
  }
  if (type === "regionOwners") {
    try {
      if (!regionOwners) throw new Error("Page directory is unavailable for residency sampling");
      const owners = regionOwners();
      send({ type, owners });
    } catch (cause) { send({ type, error: cause.message }); }
    return;
  }
  if (abort) {
    abortPending();
    return;
  }
  const job = pending.get(id);
  if (!job) return;
  pending.delete(id);
  if (error) job.reject(new Error(error));
  else job.resolve(value);
});

function send(message) {
  if (process.connected) process.send(message);
}

async function run({ directory, members, assetBase }) {
  for (const [index, member] of members.entries()) {
    const transport = member.transport;
    if (!transport.directory && transport.kind !== "unix") {
      transport.directory = join(directory, String(index));
      await mkdir(transport.directory, { mode: 0o700 });
    }
    transport.exchange = (channel, coordinates) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, index, channel, coordinates });
    });
  }
  return joinGroup({ transport: { kind: "unix", directory }, members, assetBase,
    onRegionOwners(sample) { regionOwners = sample; } }, controller.signal);
}
