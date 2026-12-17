import type { CapabilityDescriptor } from "@fabric/contract";
import { createHost as createUnaryHost } from "./host.ts";
import type { ApplicationHost } from "../../src/types.ts";

const descriptor: CapabilityDescriptor = {
  id: "counter", contract: 1, verbs: [
    { name: "get", description: "Reads state", input: { type: "object" }, output: { type: "number" } },
    { name: "stats", description: "Reads stream counters", input: { type: "object" }, output: {
      type: "object", properties: { pulls: { type: "number" }, stops: { type: "number" } }, required: ["pulls", "stops"],
    } },
    { name: "items", description: "Streams items", stream: true, input: { type: "string" }, output: { type: "number" } },
  ],
};

export function createHost(data: unknown = null, onWaiting?: () => void, onStopped?: () => void): ApplicationHost {
  const owner = createUnaryHost(data);
  let pulls = 0, stops = 0;
  return {
    ...owner,
    async create(...args) { return { ...await owner.create(...args), descriptor }; },
    async inspect(name) { return { ...await owner.inspect(name), descriptor }; },
    async invoke(name, verb, value, options) {
      if (verb === "stats") return { pulls, stops };
      return owner.invoke(name, verb, value, options);
    },
    async *stream(name, verb, mode, { signal } = {}) {
      await owner.inspect(name);
      if (verb !== "items") throw new Error("Unknown fixture stream");
      try {
        pulls++;
        if (mode === "invalid") { yield "invalid"; return; }
        if (mode === "oversized") { yield "x".repeat(70 * 1024); return; }
        yield 10;
        pulls++;
        if (mode === "wait") {
          signal?.throwIfAborted();
          const stopped = new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          onWaiting?.();
          await stopped;
        }
        yield 20;
      } finally { stops++; onStopped?.(); }
    },
  };
}
