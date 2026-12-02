import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { bootRemote, createRemoteLoader } from "./remote.mjs";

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

export function bootNodeMachine(manifestUrl, options) {
  return useRemote(manifestUrl, remote => bootRemote(remote, options));
}

export function loadNodeRemote(manifestUrl, expose) {
  return useRemote(manifestUrl, remote => remote.load(expose));
}
