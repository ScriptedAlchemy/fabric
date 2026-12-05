const unavailable = Symbol.for("unkernel.fabric.unavailable");

export class FabricUnavailableError extends Error {
  static [Symbol.hasInstance](error) {
    if (this !== FabricUnavailableError) return super[Symbol.hasInstance](error);
    return super[Symbol.hasInstance](error) || error?.[unavailable] === true;
  }

  constructor(capability, reason) {
    super(`Fabric needs ${capability}: ${reason}`);
    this.name = "FabricUnavailableError";
    this.capability = capability;
    this.reason = reason;
    Object.defineProperty(this, unavailable, { value: true });
  }
}
