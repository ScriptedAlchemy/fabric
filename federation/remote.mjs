import { createInstance } from "@module-federation/enhanced/runtime";
import { artifactPlugin } from "./artifact-plugin.mjs";

const remoteName = "unkernel_remote";

export { artifactPlugin };

export function createRemoteLoader(name, options) {
  let registered, pending = Promise.resolve();
  const federation = createInstance({ name, plugins: [artifactPlugin(options)] });
  return (manifestUrl) => {
    const entry = new URL(manifestUrl).href;
    return { load(expose) {
      // A remote handle keeps its source even when another handle uses the same alias.
      const task = pending.then(() => {
        if (registered !== entry) {
          federation.registerRemotes([{ name: remoteName, entry, type: "script" }], { force: Boolean(registered) });
          registered = entry;
        }
        return federation.loadRemote(`${remoteName}/${expose}`);
      });
      pending = task.then(() => {}, () => {});
      return task;
    } };
  };
}

export async function bootRemote(remote, options) {
  options?.signal?.throwIfAborted();
  const machine = await remote.load("machine");
  options?.signal?.throwIfAborted();
  return machine.boot(options);
}
