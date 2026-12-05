import { createInstance } from "@module-federation/enhanced/runtime";
import type { ModuleFederation } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "./node-remotes.ts";
import { bootRemote } from "./remote.ts";
import type { MachineBootOptions, RemoteLoader } from "./remote.ts";

export { nodeRemotes };

const remoteName = "unkernel_remote";
let federation: ModuleFederation | undefined, registered: string | undefined, pending = Promise.resolve();

// One registration at a time: a remote name maps to one manifest per runtime.
function useRemote<T>(manifestUrl: string | URL, use: (load: RemoteLoader["load"]) => Promise<T>) {
  const task = pending.then(() => {
    const runtime = federation ??= createInstance({ name: "unkernel_server", remotes: [], plugins: [nodeRemotes()] });
    const entry = new URL(manifestUrl).href;
    if (registered !== entry) {
      runtime.registerRemotes([{ name: remoteName, entry, type: "script" }], { force: Boolean(registered) });
      registered = entry;
    }
    return use(<Result>(expose: string) => runtime.loadRemote<Result>(`${remoteName}/${expose}`));
  });
  pending = task.then(() => {}, () => {});
  return task;
}

export function loadNodeRemote<T = unknown>(manifestUrl: string | URL, expose: string) {
  return useRemote(manifestUrl, load => load<T>(expose));
}

export function bootNodeMachine(manifestUrl: string | URL, options: MachineBootOptions = {}) {
  return bootRemote({ load: expose => loadNodeRemote(manifestUrl, expose) }, options);
}
