export class FabricUnavailableError extends Error {
  constructor(capability, reason) {
    super(`Fabric needs ${capability}: ${reason}`);
    this.name = "FabricUnavailableError";
    this.capability = capability;
    this.reason = reason;
  }
}

export function distributedSnapshotError() {
  return new FabricUnavailableError("distributed-checkpoint", "saving or resuming a coherent guest requires checkpointing both hosts together");
}
