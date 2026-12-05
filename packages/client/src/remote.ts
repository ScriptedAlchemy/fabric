import { createInstance } from "@module-federation/enhanced/runtime";
import type { CreateKernelOptions, KernelHandle } from "unkernel";
import { artifactPlugin } from "./artifact-plugin.ts";
import type { ArtifactPluginOptions } from "./artifact-plugin.ts";

const remoteName = "unkernel_remote";

export { artifactPlugin };

export type MachineBootOptions = CreateKernelOptions & { onlineCpus?: number; worker?: boolean };

export interface RemoteLoader {
  load<T = unknown>(expose: string): Promise<T | null>;
}

export function createRemoteLoader(name: string, options?: ArtifactPluginOptions) {
  let registered: string | undefined;
  const federation = createInstance({ name, remotes: [], plugins: [artifactPlugin(options)] });
  return (manifestUrl: string | URL): RemoteLoader => {
    const entry = new URL(manifestUrl);
    if (registered !== entry.href) {
      federation.registerRemotes([{ name: remoteName, entry: entry.href, type: "script" }], { force: Boolean(registered) });
      registered = entry.href;
    }
    return { load: <T>(expose: string) => federation.loadRemote<T>(`${remoteName}/${expose}`) };
  };
}

export async function bootRemote(remote: RemoteLoader, options?: MachineBootOptions): Promise<KernelHandle> {
  const machine = await remote.load<{ boot(options?: MachineBootOptions): Promise<KernelHandle> }>("machine");
  if (typeof machine?.boot !== "function") throw new TypeError("The machine expose has no boot() method");
  return machine.boot(options);
}
