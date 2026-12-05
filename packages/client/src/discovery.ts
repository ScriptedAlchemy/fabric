import type { ModuleFederationRuntimePlugin } from "@module-federation/enhanced/runtime";

type SnapshotArgs = Parameters<NonNullable<ModuleFederationRuntimePlugin["afterLoadSnapshot"]>>[0];

export function remoteSnapshotInfo({ moduleInfo, remoteSnapshot }: SnapshotArgs) {
  return { name: moduleInfo.name, entry: "entry" in moduleInfo ? moduleInfo.entry : undefined,
    exposes: ("modules" in remoteSnapshot ? remoteSnapshot.modules ?? [] : []).map(module => module.moduleName) };
}

/** Observe the standard manifest exposes of each trusted remote the host resolves or preloads. */
export function fabricDiscovery(onRemote: (remote: ReturnType<typeof remoteSnapshotInfo>) => void): ModuleFederationRuntimePlugin {
  return {
    name: "unkernel_discovery",
    afterLoadSnapshot(args) {
      const remote = remoteSnapshotInfo(args);
      if (remote.exposes.some(name => ["machine", "startup", "state", "compute"].includes(name))) onRemote(remote);
      return args;
    },
  };
}
