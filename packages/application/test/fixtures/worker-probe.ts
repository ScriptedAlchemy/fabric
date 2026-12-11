import { setInterval } from "node:timers";
import { setTimeout } from "node:timers/promises";
import { field } from "@fabric/contract/wire";
import { createLocalApplicationHost } from "../../src/local-host.ts";
import { createHost as createFixtureHost } from "./host.ts";

/** Worker-only bootstrap modes. HTTP fixtures do not import this module. */
export async function createHost(data: unknown) {
  const mode = field(data, "mode");
  if (mode === "hang-startup") {
    setInterval(() => undefined, 1_000);
    return new Promise(() => undefined);
  }
  if (mode === "throw-startup") throw new Error("bootstrap failed");
  if (mode === "large-result") return createLocalApplicationHost({
    id: "large-result-worker",
    async load(request) {
      return {
        release: "a".repeat(64), contractVersion: 1, instance: {},
        descriptor: { id: request.capability, contract: 1, verbs: [
          { name: "text", description: "Returns the requested number of characters", input: { type: "integer" }, output: { type: "string" } },
        ] },
        async invoke(_verb, input) { return "x".repeat(Number(input)); },
        async close() {},
      };
    },
  });
  const host = createFixtureHost(data);
  if (mode !== "late-result") return host;
  return {
    ...host,
    async invoke(name: string, verb: string, input: unknown, options?: { signal?: AbortSignal }) {
      if (verb === "wait") {
        await host.invoke(name, "add", 1);
        await setTimeout(300);
        return 7;
      }
      return host.invoke(name, verb, input, options);
    },
  };
}
