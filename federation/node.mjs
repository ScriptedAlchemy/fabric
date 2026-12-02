import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { bootRemote, createRemoteLoader, kernelBytes } from "./remote.mjs";

const require = createRequire(import.meta.url);
const selectRemote = createRemoteLoader("unkernel_server", {
  read: async (url, init) => url.protocol === "file:"
    ? new Response(await readFile(url))
    : fetch(url, init),
  loadEntry({ origin }) {
    const entry = new URL(origin.options.remotes[0].entry);
    if (entry.protocol === "file:") {
      return require(fileURLToPath(new URL("remoteEntry.js", entry)));
    }
  },
});

let pending = Promise.resolve();

function useRemote(manifestUrl, use) {
  const task = pending.then(() => use(selectRemote(manifestUrl)));
  pending = task.then(() => {}, () => {});
  return task;
}

async function clusterWorkerSource(remote) {
  const response = await remote.asset("worker/cluster-cpu-worker.js");
  if (!response.ok) throw new Error(`Cluster CPU worker request failed with HTTP ${response.status}`);
  return response.text();
}

export function bootNodeMachine(manifestUrl, options = {}) {
  return useRemote(manifestUrl, async remote => {
    if (!options.cluster) return bootRemote(remote, options);
    const { cluster, cpus, memoryMiB, signal } = options;
    const runtime = await remote.load("cluster");
    return runtime.bootClusterKernel(await kernelBytes(remote), { ...cluster, cpus, memoryMiB, signal, workerSource: await clusterWorkerSource(remote) });
  });
}

export function joinNodeMachine(manifestUrl, options) {
  return useRemote(manifestUrl, async remote => {
    const runtime = await remote.load("cluster");
    return runtime.runClusterSecondary(await kernelBytes(remote), { ...options, workerSource: await clusterWorkerSource(remote) });
  });
}

export function loadNodeRemote(manifestUrl, expose) {
  return useRemote(manifestUrl, remote => remote.load(expose));
}
