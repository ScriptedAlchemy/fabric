import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "./node-remotes.mjs";

export { nodeRemotes };

const remoteName = "unkernel_remote";
let federation, registered, pending = Promise.resolve();

// One registration at a time: a remote name maps to one manifest per runtime.
function useRemote(manifestUrl, use) {
  const task = pending.then(() => {
    federation ??= createInstance({ name: "unkernel_server", plugins: [nodeRemotes()] });
    const entry = new URL(manifestUrl).href;
    if (registered !== entry) {
      federation.registerRemotes([{ name: remoteName, entry, type: "script" }], { force: Boolean(registered) });
      registered = entry;
    }
    return use(expose => federation.loadRemote(`${remoteName}/${expose}`));
  });
  pending = task.then(() => {}, () => {});
  return task;
}

export function loadNodeRemote(manifestUrl, expose) {
  return useRemote(manifestUrl, load => load(expose));
}

export function bootNodeMachine(manifestUrl, options = {}) {
  return loadNodeRemote(manifestUrl, "machine").then(machine => machine.boot(options));
}
