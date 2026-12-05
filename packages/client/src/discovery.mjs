export function remoteSnapshotInfo({ moduleInfo, remoteSnapshot }) {
  return { name: moduleInfo.name, entry: moduleInfo.entry,
    exposes: (remoteSnapshot.modules ?? []).map(module => module.moduleName) };
}

/** Observe the standard manifest exposes of each trusted remote the host resolves or preloads. */
export function fabricDiscovery(onRemote) {
  return {
    name: "unkernel_discovery",
    afterLoadSnapshot(args) {
      const remote = remoteSnapshotInfo(args);
      if (remote.exposes.some(name => ["machine", "startup", "state", "compute"].includes(name))) onRemote(remote);
      return args;
    },
  };
}
