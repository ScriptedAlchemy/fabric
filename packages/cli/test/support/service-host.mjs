import { Int, Null, String, capability, unary } from "@fabric/application/contract";
import { createLocalApplicationHost } from "@fabric/application/local-host";

export const Counter = capability("test.counter", 1, {
  add: unary(Int, Int, "Add to the counter"),
  read: unary(Null, Int, "Read the counter"),
  fail: unary(String, Int, "Fail with the input in the error"),
});

export function startPeerApplication() {
  const host = createLocalApplicationHost({
    id: "counters",
    resources: { state: { count: 0 } },
    async load(request, { resources }) {
      const { state } = resources;
      return {
        release: request.release, contractVersion: 1, descriptor: Counter.descriptor, instance: state,
        async invoke(verb, input) {
          if (verb === "add") return state.count += input;
          if (verb === "read") return state.count;
          const error = new Error(`refused ${input} at /private/${input}`);
          error.name = `Leak${input.replaceAll("-", "")}`;
          error.code = `code-${input}`;
          throw error;
        },
        async close() {},
      };
    },
  });
  return { host, allow: new Set([process.env.FABRIC_SERVICE_TEST_CALLER]) };
}
