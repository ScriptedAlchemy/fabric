import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { readTextAsset, remoteBase } from "../../../federation/fabric/assets.mjs";
import { openPeer } from "./transport.mjs";

function serializeMember({ cpus, transport }) {
  if (!Number.isSafeInteger(cpus) || cpus < 1 || !["auto", "rdma", "unix"].includes(transport?.kind)) {
    throw new TypeError("Each member needs a positive core count and a negotiable or Unix transport");
  }
  const { exchange, ...link } = transport;
  if (link.kind !== "unix" && typeof exchange !== "function") throw new TypeError("Missing member coordinate exchange");
  return { cpus, transport: link };
}

export async function openGroupPeer(members, { base, signal, reserve = [] }) {
  if (!Array.isArray(members) || !members.length || (members.length === 1 && !reserve.length)) throw new TypeError("A group needs two remote members or one with a reserve");
  const data = members.map(serializeMember);
  const grants = new Map(reserve.map(({ slot, cpus }) => [slot, cpus]));
  if (grants.size !== reserve.length || [...grants].some(([slot, cpus]) => typeof slot !== "string" || !slot || slot.length > 128 || !Number.isSafeInteger(cpus) || cpus < 1)) {
    throw new TypeError("Invalid reserve slot or CPU count");
  }
  const requests = new Map(), transports = new Map(members.map(({ transport }, index) => [index, transport]));
  let next = 0;
  signal?.throwIfAborted();
  const source = await readTextAsset("worker/group-worker.js", base);
  const directory = await mkdtemp(join(tmpdir(), "uk-group-"));
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let worker, link, finished, exited;
  let sample, closed;
  function stopSamples(error) {
    closed ??= error ?? new Error("Fabric directory closed");
    for (const { reject } of requests.values()) reject(closed);
    requests.clear();
    sample?.reject(closed);
    sample = undefined;
  }
  function send(message) {
    if (worker?.connected) worker.send(message, error => { if (error && !controller.signal.aborted) controller.abort(error); });
  }
  async function request(type, values, signal) {
    if (closed) throw closed;
    signal?.throwIfAborted();
    const id = ++next, pending = Promise.withResolvers();
    const cancel = () => send({ type: "cancelLeaf", request: id });
    const { transport, ...fields } = values;
    if (type === "addLeaf") {
      if (!grants.has(fields.slot)) throw new Error("Unknown reserve slot");
      const { transport: link } = serializeMember({ cpus: grants.get(fields.slot), transport });
      fields.transport = link;
      transports.set("join-" + id, transport);
    }
    requests.set(id, pending);
    signal?.addEventListener("abort", cancel, { once: true });
    send({ type, request: id, ...fields });
    try {
      const result = await pending.promise;
      if (signal?.aborted && type === "addLeaf") {
        await request("abortLeaf", { slot: fields.slot, admission: id });
        throw signal.reason;
      }
      return result;
    } catch (error) {
      throw signal?.aborted ? signal.reason : error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      requests.delete(id);
      transports.delete("join-" + id);
    }
  }
  const abort = () => { stopSamples(stop.reason); send({ abort: true }); };
  async function stopWorker() {
    if (!worker) return;
    worker.kill();
    await exited;
  }
  try {
    // A guest fault can hold a process-wide V8 lock while it waits for the
    // directory. A worker thread in that same process can deadlock on it.
    worker = spawn(process.execPath, ["--input-type=commonjs", "-"], {
      stdio: ["pipe", "ignore", "inherit", "ipc"], serialization: "advanced",
    });
    exited = new Promise(resolve => worker.once("close", resolve));
    stop.addEventListener("abort", abort, { once: true });
    stop.throwIfAborted();
    finished = new Promise((resolve, reject) => {
      let result;
      worker.on("message", async message => {
        if (message.type === "admission") {
          const pending = requests.get(message.request);
          if (message.error) pending?.reject(new Error(message.error));
          else pending?.resolve(message.value);
          return;
        }
        if (message.type === "regionOwners") {
          if (message.error) sample?.reject(new Error(message.error));
          else sample?.resolve(message.owners);
          sample = undefined;
          return;
        }
        if (message.result) { result = message.result; return; }
        if (message.error) { reject(new Error(message.error)); return; }
        const { id, index, channel, coordinates } = message;
        try {
          const value = await transports.get(index).exchange(channel, coordinates);
          send({ id, value });
        } catch (error) { send({ id, error: String(error.message ?? error) }); }
      });
      worker.once("error", reject);
      worker.once("exit", code => code === 0 && result ? resolve(result) : reject(new Error(`Fabric directory exited with code ${code}`)));
    });
    worker.stdin.on("error", error => controller.abort(error));
    worker.stdin.end(source);
    send({ type: "start", options: { members: data, reserve, directory, assetBase: remoteBase(base).href } });
    finished.then(() => stopSamples(), error => { stopSamples(error); controller.abort(error); });
    link = await openPeer("primary", { kind: "unix", directory }, { signal: stop });
    return { ...link, kind: "group",
      ...(grants.size && {
        addLeaf({ slot, transport, signal }) { return request("addLeaf", { slot, transport }, signal); },
        abortLeaf(slot) { return request("abortLeaf", { slot }); },
      }),
      regionOwners() {
        if (closed) return Promise.reject(closed);
        if (!sample) {
          sample = Promise.withResolvers();
          send({ type: "regionOwners" });
        }
        return sample.promise;
      },
      async close(error) {
        stopSamples(error);
        try {
          if (error || stop.aborted) controller.abort(error);
          await link.close();
          if (controller.signal.aborted) await stopWorker();
          return await finished;
        } finally {
          stop.removeEventListener("abort", abort);
          await stopWorker();
          await rm(directory, { recursive: true, force: true });
        }
      } };
  } catch (error) {
    stop.removeEventListener("abort", abort);
    await stopWorker();
    await rm(directory, { recursive: true, force: true });
    throw stop.aborted ? stop.reason : error;
  }
}
