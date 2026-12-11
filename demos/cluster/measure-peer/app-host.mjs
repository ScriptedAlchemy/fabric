// Trusted measurement application host for scripts/measure-peer-* latency runs.
// The operator starts a Fabric provider with --application-host pointing at this file.
import { setTimeout as delay } from "node:timers/promises";

const descriptor = {
  id: "measure-peer-latency",
  contract: 1,
  verbs: [
    { name: "hot", description: "An immediate reply.", input: { type: "object" }, output: { type: "object" } },
    { name: "slow", description: "A deliberately delayed reply.", input: { type: "object" }, output: { type: "object" } },
  ],
};

const host = {
  id: "measure-peer-latency",
  kind: "local",
  resources: ["cpu", "timer"],
  async create(request) {
    return {
      host: this.id,
      name: request.name,
      capability: request.capability,
      release: "0".repeat(64),
      contractVersion: 1,
      descriptor,
    };
  },
  async inspect(name) {
    return { host: this.id, name, capability: "measure-peer-latency", release: "0".repeat(64), contractVersion: 1, descriptor };
  },
  async invoke(name, verb, input = {}) {
    if (verb === "slow") {
      const milliseconds = Number(input?.ms ?? 20);
      await delay(Math.max(0, milliseconds));
      return { verb, name, ok: true, ms: milliseconds };
    }
    if (verb === "hot") return { verb, name, ok: true, sequence: Number(input?.sequence ?? 0) };
    throw new Error(`Unknown measurement verb ${verb}`);
  },
  async retain() {},
  async release() {},
  async close() {},
  async dispose() {},
};

export async function startPeerApplication() {
  // Fabric membership and grant checks still admit only enrolled providers.
  return { host, allow: { has: () => true } };
}
