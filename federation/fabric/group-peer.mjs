import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { readTextAsset, remoteBase } from "./assets.mjs";
import { openPeer } from "./transport.mjs";

export async function openGroupPeer(members, { base, signal }) {
  if (!Array.isArray(members) || members.length < 2) throw new TypeError("A group needs at least two remote members");
  const data = members.map(({ cpus, transport }) => {
    if (!Number.isSafeInteger(cpus) || cpus < 1 || !["auto", "rdma", "unix"].includes(transport?.kind)) {
      throw new TypeError("Each member needs a positive core count and a negotiable or Unix transport");
    }
    const { exchange, ...link } = transport;
    if (link.kind !== "unix" && typeof exchange !== "function") throw new TypeError("Missing member coordinate exchange");
    return { cpus, transport: link };
  });
  signal?.throwIfAborted();
  const source = await readTextAsset("worker/group-worker.js", base);
  const directory = await mkdtemp(join(tmpdir(), "uk-group-"));
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let worker, link, finished, exited;
  let sample, closed;
  function stopSamples(error) {
    closed ??= error ?? new Error("Fabric directory closed");
    sample?.reject(closed);
    sample = undefined;
  }
  function send(message) {
    if (worker?.connected) worker.send(message, error => { if (error && !controller.signal.aborted) controller.abort(error); });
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
          const value = await members[index].transport.exchange(channel, coordinates);
          send({ id, value });
        } catch (error) { send({ id, error: String(error.message ?? error) }); }
      });
      worker.once("error", reject);
      worker.once("exit", code => code === 0 && result ? resolve(result) : reject(new Error(`Fabric directory exited with code ${code}`)));
    });
    worker.stdin.on("error", error => controller.abort(error));
    worker.stdin.end(source);
    send({ type: "start", options: { members: data, directory, assetBase: remoteBase(base).href } });
    finished.then(() => stopSamples(), error => { stopSamples(error); controller.abort(error); });
    link = await openPeer("primary", { kind: "unix", directory }, { signal: stop });
    return { ...link, kind: "group",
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
