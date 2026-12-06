import { nodeRemotes } from "./node-remotes.ts";
import { bootRemote, createRemoteLoader } from "./remote.ts";
import type { MachineBootOptions } from "./remote.ts";

export { nodeRemotes };

const createRemote = createRemoteLoader("unkernel_server", nodeRemotes());

export function loadNodeRemote<T = unknown>(manifestUrl: string | URL, expose: string) {
  return createRemote(manifestUrl).load<T>(expose);
}

export function bootNodeMachine(manifestUrl: string | URL, options: MachineBootOptions = {}) {
  return bootRemote(createRemote(manifestUrl, options.signal), options);
}
