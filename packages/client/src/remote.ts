import { createInstance } from "@module-federation/runtime";
import type { ModuleFederation, ModuleFederationRuntimePlugin } from "@module-federation/runtime";
import type { CreateKernelOptions, KernelHandle } from "unkernel";
import { untilAbort } from "./abort.ts";

const remoteName = "unkernel_remote";

export type MachineBootOptions = CreateKernelOptions & { onlineCpus?: number; worker?: boolean; signal?: AbortSignal };

export interface RemoteLoader {
  load<T = unknown>(expose: string): Promise<T | null>;
}

export function createRemoteLoader(name: string, plugin: ModuleFederationRuntimePlugin) {
  let federation: ModuleFederation | undefined;
  let registered: string | undefined;
  let pending: Promise<unknown> = Promise.resolve();
  return (manifestUrl: string | URL, signal?: AbortSignal): RemoteLoader => {
    const source = String(manifestUrl);
    return { load<T>(expose: string) {
      // A remote handle keeps its source even when another handle uses the same alias.
      const task = pending.then(() => {
        signal?.throwIfAborted();
        const entry = new URL(source).href;
        const runtime = federation ??= createInstance({ name, remotes: [], plugins: [plugin] });
        if (registered !== entry) {
          runtime.registerRemotes([{ name: remoteName, entry, type: "script" }], { force: Boolean(registered) });
          registered = entry;
        }
        return runtime.loadRemote<T>(`${remoteName}/${expose}`);
      });
      pending = task.then(() => {}, () => {});
      return task;
    } };
  };
}

export async function bootRemote(remote: RemoteLoader, options?: MachineBootOptions): Promise<KernelHandle> {
  const signal = options?.signal;
  const machine = await untilAbort(() => remote.load<{ boot(options?: MachineBootOptions): Promise<KernelHandle> }>("machine"), signal);
  if (typeof machine?.boot !== "function") throw new TypeError("The machine expose has no boot() method");
  // A remote may finish booting after cancellation even if it ignores the signal.
  return untilAbort(() => machine.boot(options), signal, vm => vm.stop());
}
