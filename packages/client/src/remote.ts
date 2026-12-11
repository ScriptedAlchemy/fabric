import { createInstance } from "@module-federation/runtime";
import type { ModuleFederation, ModuleFederationRuntimePlugin } from "@module-federation/runtime";
import type { CreateKernelOptions, KernelHandle } from "unkernel";
import { untilAbort } from "./abort.ts";

const remoteName = "unkernel_remote";

interface ScriptEntry {
  pending: Promise<void>;
  entry?: string;
  exports?: unknown;
}

// Classic scripts publish one global. Serialize only entries that share it, not their exposes or other remotes.
const scriptEntries = new Map<string, ScriptEntry>();
const moduleTypes = new Set(["module", "esm", "commonjs-module"]);

function remoteIdentity(): ModuleFederationRuntimePlugin {
  const held = new WeakMap<object, { state: ScriptEntry; release: () => void }>();
  return {
    name: "unkernel_remote_identity",
    afterResolve(args) {
      // The snapshot plugin has replaced the registration's name with the manifest's global name.
      // Module exports need a distinct cache bucket even when two builds use the same published name.
      if (moduleTypes.has(args.remoteInfo.type)) args.remoteInfo.entryGlobalName = args.remoteInfo.name;
      return args;
    },
    async loadEntry({ remoteInfo }) {
      if (moduleTypes.has(remoteInfo.type)) return;
      const key = remoteInfo.entryGlobalName;
      let state = scriptEntries.get(key);
      if (!state) scriptEntries.set(key, state = { pending: Promise.resolve() });
      const previous = state.pending;
      const turn = Promise.withResolvers<void>();
      state.pending = turn.promise;
      await previous;
      held.set(remoteInfo, { state, release: turn.resolve });
      if (state.entry && state.entry !== remoteInfo.entry && Reflect.get(globalThis, key) === state.exports) {
        // Clear only a bucket this loader previously saw populated by a different entry.
        if (!Reflect.deleteProperty(globalThis, key) && !Reflect.set(globalThis, key, undefined)) {
          throw new TypeError(`Cannot replace the federation script global ${key}`);
        }
      }
    },
    afterLoadEntry({ remoteInfo, remoteEntryExports, error }) {
      const turn = held.get(remoteInfo);
      if (!turn) return; // Cached notifications did not acquire an entry-loading turn.
      held.delete(remoteInfo);
      if (!error && remoteEntryExports && Reflect.get(globalThis, remoteInfo.entryGlobalName) === remoteEntryExports) {
        turn.state.entry = remoteInfo.entry;
        turn.state.exports = remoteEntryExports;
      }
      turn.release();
    },
  };
}

export type MachineBootOptions = CreateKernelOptions & { onlineCpus?: number; worker?: boolean; signal?: AbortSignal };

export interface RemoteLoader {
  load<T = unknown>(expose: string): Promise<T | null>;
}

export function createRemoteLoader(name: string, plugin: ModuleFederationRuntimePlugin) {
  let federation: ModuleFederation | undefined;
  // getRandomValues also works on HTTP pages, where the secure-context randomUUID API is unavailable.
  const prefix = `${remoteName}_${crypto.getRandomValues(new Uint32Array(4)).join("_")}`;
  const remotes = new Map<string, { name: string; loads: Map<string, Promise<unknown>> }>();
  let nextRemote = 0;
  return (manifestUrl: string | URL, signal?: AbortSignal): RemoteLoader => {
    const source = String(manifestUrl);
    return { async load<T>(expose: string) {
      signal?.throwIfAborted();
      const entry = new URL(source).href;
      const runtime = federation ??= createInstance({ name, remotes: [], plugins: [remoteIdentity(), plugin] });
      let remote = remotes.get(entry);
      if (!remote) {
        remote = { name: `${prefix}_${nextRemote++}`, loads: new Map() };
        runtime.registerRemotes([{ name: remote.name, entry, type: "script" }]);
        remotes.set(entry, remote);
      }
      let task = remote.loads.get(expose);
      if (!task) {
        task = runtime.loadRemote(`${remote.name}/${expose}`);
        remote.loads.set(expose, task);
        const clear = () => { if (remote.loads.get(expose) === task) remote.loads.delete(expose); };
        void task.then(clear, clear);
      }
      // Cancellation belongs to this caller; another caller can still use the shared load.
      return untilAbort(() => task as Promise<T | null>, signal);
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
