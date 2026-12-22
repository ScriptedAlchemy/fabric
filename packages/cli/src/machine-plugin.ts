import type { ModuleFederationRuntimePlugin } from "@module-federation/runtime";
import type { Machine } from "./machine.ts";

/**
 * Lets a federation host use a machine as a remote. `loadRemote("checks/test")` answers the function `checks.test`, and
 * `loadRemote("checks")` the whole machine, so that both forms share one call path.
 *
 *     createInstance({ name: "app", remotes: [{ name: "checks", entry: "fabric:checks" }], plugins: [fabricPlugin({ checks })] });
 */
export function fabricPlugin(machines: Readonly<Record<string, Machine<object>>>): ModuleFederationRuntimePlugin {
  return {
    name: "fabric-machines",
    loadEntry({ remoteInfo }) {
      if (!Object.hasOwn(machines, remoteInfo.name)) return;
      const machine = machines[remoteInfo.name]!;
      const container = {
        init() {},
        get(expose: string) {
          const value = expose === "." ? machine : (machine as unknown as Record<string, unknown>)[expose.slice(2)];
          return Promise.resolve(() => value);
        },
      };
      return Promise.resolve(container) as never;
    },
  };
}
