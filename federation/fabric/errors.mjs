export class FabricUnavailableError extends Error {
  constructor(capability, reason) {
    super(`Fabric needs ${capability}: ${reason}`);
    this.name = "FabricUnavailableError";
    this.capability = capability;
    this.reason = reason;
  }
}

export function distributedSnapshotError() {
  return new FabricUnavailableError("distributed-checkpoint", "commit and hold callbacks require a coordinated clock update on every fabric host");
}
