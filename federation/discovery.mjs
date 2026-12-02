/** Observe the standard manifest exposes of each trusted remote the host resolves or preloads. */
export function fabricDiscovery(onRemote) {
  return {
    name: "unkernel_discovery",
    afterLoadSnapshot(args) {
      const { moduleInfo, remoteSnapshot } = args;
      const exposes = (remoteSnapshot.modules ?? []).map(module => module.moduleName);
      if (exposes.some(name => ["machine", "startup", "state", "compute"].includes(name))) {
        onRemote({ name: moduleInfo.name, entry: moduleInfo.entry, exposes });
      }
      return args;
    },
  };
}
