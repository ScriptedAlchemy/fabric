import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { joinGroup } from "./group.mjs";

const pending = new Map(), controller = new AbortController();
let nextId = 0, regionOwners, admission, directory;
const opening = new Map();
function abortPending(reason) {
  controller.abort(reason);
  for (const job of pending.values()) job.reject(controller.signal.reason);
  pending.clear();
}
process.on("disconnect", () => abortPending(new Error("Fabric directory parent disconnected")));
process.on("message", ({ id, value, error, abort, type, options, request, slot, transport, admission: expected }) => {
  if (type === "start") {
    run(options).finally(() => rm(options.directory, { recursive: true, force: true }))
      .then(result => send({ result }), error => send({ error: error.message }))
      .finally(() => { if (process.connected) process.disconnect(); });
    return;
  }
  if (type === "cancelLeaf") {
    for (const attempt of opening.values()) if (attempt.id === request) attempt.controller.abort();
    return;
  }
  if (type === "addLeaf" || type === "abortLeaf") {
    const reply = (value, error) => send({ type: "admission", request, value, error: error?.message });
    async function runRequest() {
      if (!admission) throw new Error("Fabric guest has no running admission service");
      if (type === "abortLeaf") {
        const active = opening.get(slot);
        if (active && (expected === undefined || active.id === expected)) {
          active.controller.abort();
          await active.done.promise;
        }
        await admission.abortLeaf(slot, expected);
        return;
      }
      if (opening.has(slot)) throw new Error("Reserve slot is already opening");
      const abort = new AbortController(), done = Promise.withResolvers();
      opening.set(slot, { id: request, controller: abort, done });
      const index = "join-" + request;
      try {
        await prepareTransport(transport, index, abort.signal);
        return await admission.addLeaf({ slot, transport, admissionId: request, signal: abort.signal });
      } catch (error) {
        if (transport.directory === join(directory, index)) await rm(transport.directory, { recursive: true, force: true });
        throw error;
      } finally { opening.delete(slot); done.resolve(); }
    }
    runRequest().then(value => reply(value), error => reply(undefined, error));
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

async function prepareTransport(transport, index, signal = controller.signal) {
  if (!transport.directory && transport.kind !== "unix") {
    transport.directory = join(directory, String(index));
    await mkdir(transport.directory, { mode: 0o700 });
  }
  transport.exchange = (channel, coordinates) => {
    signal.throwIfAborted();
    const id = nextId++, result = Promise.withResolvers();
    const cancel = () => result.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    pending.set(id, result);
    send({ id, index, channel, coordinates });
    return result.promise.finally(() => { pending.delete(id); signal.removeEventListener("abort", cancel); });
  };
}

async function run(options) {
  directory = options.directory;
  const { members, reserve, assetBase } = options;
  for (const [index, member] of members.entries()) await prepareTransport(member.transport, index);
  return joinGroup({ transport: { kind: "unix", directory }, members, reserve, assetBase,
    onAdmission(api) { admission = api; },
    onRegionOwners(sample) { regionOwners = sample; } }, controller.signal);
}
