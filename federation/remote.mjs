import { createInstance } from "@module-federation/enhanced/runtime";
import { artifactPlugin } from "./artifact-plugin.mjs";

const remoteName = "unkernel_remote";

export { artifactPlugin };

export function createRemoteLoader(name, options) {
  let registered;
  const federation = createInstance({ name, plugins: [artifactPlugin(options)] });
  return (manifestUrl) => {
    const entry = new URL(manifestUrl);
    if (registered !== entry.href) {
      federation.registerRemotes([{ name: remoteName, entry: entry.href, type: "script" }], { force: Boolean(registered) });
      registered = entry.href;
    }
    return { load: (expose) => federation.loadRemote(`${remoteName}/${expose}`) };
  };
}

export async function bootRemote(remote, options) {
  const machine = await remote.load("machine");
  return machine.boot(options);
}
