import { createInstance } from "@module-federation/runtime";
import type { CreateKernelOptions, KernelHandle } from "unkernel";
import { artifactPlugin } from "./artifact-plugin.ts";
import type { ArtifactPluginOptions } from "./artifact-plugin.ts";

const remoteName = "unkernel_remote";

export { artifactPlugin };

export type MachineBootOptions = CreateKernelOptions & { onlineCpus?: number; worker?: boolean; signal?: AbortSignal };

export interface RemoteLoader {
  load<T = unknown>(expose: string): Promise<T | null>;
}

export function createRemoteLoader(name: string, options?: ArtifactPluginOptions) {
  let registered: string | undefined;
  let pending: Promise<unknown> = Promise.resolve();
  const federation = createInstance({ name, remotes: [], plugins: [artifactPlugin(options)] });
  return (manifestUrl: string | URL): RemoteLoader => {
    const entry = new URL(manifestUrl).href;
    return { load<T>(expose: string) {
      // A remote handle keeps its source even when another handle uses the same alias.
      const task = pending.then(() => {
        if (registered !== entry) {
          federation.registerRemotes([{ name: remoteName, entry, type: "script" }], { force: Boolean(registered) });
          registered = entry;
        }
        return federation.loadRemote<T>(`${remoteName}/${expose}`);
      });
      pending = task.then(() => {}, () => {});
      return task;
    } };
  };
}

export async function bootRemote(remote: RemoteLoader, options?: MachineBootOptions): Promise<KernelHandle> {
  options?.signal?.throwIfAborted();
  const machine = await remote.load<{ boot(options?: MachineBootOptions): Promise<KernelHandle> }>("machine");
  if (typeof machine?.boot !== "function") throw new TypeError("The machine expose has no boot() method");
  options?.signal?.throwIfAborted();
  return machine.boot(options);
}
