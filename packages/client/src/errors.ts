import { field } from "./wire.ts";

const unavailable = Symbol.for("unkernel.fabric.unavailable");

export class FabricUnavailableError extends Error {
  declare capability: string;
  declare reason: string;
  declare status?: number | undefined;

  static [Symbol.hasInstance](error: unknown): boolean {
    if (this !== FabricUnavailableError) return super[Symbol.hasInstance](error);
    return super[Symbol.hasInstance](error) || field(error, unavailable) === true;
  }

  constructor(capability: string, reason: string) {
    super(`Fabric needs ${capability}: ${reason}`);
    this.name = "FabricUnavailableError";
    this.capability = capability;
    this.reason = reason;
    Object.defineProperty(this, unavailable, { value: true });
  }
}
