export class FabricUnavailableError extends Error {
  constructor(capability, reason) {
    super(`Fabric needs ${capability}: ${reason}`);
    this.name = "FabricUnavailableError";
    this.capability = capability;
    this.reason = reason;
  }
}
