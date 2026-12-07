import { setTimeout } from "node:timers/promises";
import type { CapabilityDescriptor, JsonValue } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import { createLocalApplicationHost } from "../../src/local-host.ts";

export function createHost(data: unknown = null) {
  const requestedId = field(data, "id");
  const id = typeof requestedId === "string" ? requestedId : "worker";
  return createLocalApplicationHost({
    id,
    resources: { store: { value: 0 } },
    async load(request, context) {
      let value = typeof context.configuration === "number" ? context.configuration : 0;
      const descriptor: CapabilityDescriptor = {
        id: request.capability, contracts: [1], verbs: [
          { name: "add", description: "Adds a number", input: { type: "number" }, output: { type: "number" } },
          { name: "get", description: "Reads state", input: { type: "object" }, output: { type: "number" } },
          { name: "wait", description: "Records one start and waits for cancellation", input: { type: "object" }, output: { type: "number" } },
          { name: "exit", description: "Terminates a worker for loss tests", input: { type: "object" }, output: { type: "number" } },
        ],
      };
      const instance = {
        async add(amount: number) {
          const dependency = context.dependencies.counter;
          const add = field(dependency, "add");
          if (typeof add === "function") return Reflect.apply(add, dependency, [amount]);
          value += amount;
          return value;
        },
        get() { return value; },
      };
      return {
        release: request.release ?? "a".repeat(64), contractVersion: 1, descriptor, instance,
        async invoke(verb, input, options = {}): Promise<JsonValue> {
          if (verb === "add" && typeof input === "number") return instance.add(input);
          if (verb === "get") return value;
          if (verb === "wait") {
            value++;
            await setTimeout(60_000, undefined, { signal: options.signal ?? context.signal });
            return value;
          }
          if (verb === "exit") process.exit(42);
          throw new Error("Unknown fixture verb");
        },
        async close() {},
      };
    },
  });
}
