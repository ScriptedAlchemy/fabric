export const descriptor = {
  id: "demo.counter", contracts: [1],
  verbs: [
    { name: "add", description: "Add to the persistent counter", input: { type: "integer" }, output: { type: "integer" } },
    { name: "read", description: "Read the persistent counter", input: { type: "object", nullable: true }, output: { type: "integer" } },
  ],
};

export function open({ resources }) {
  const state = resources.state;
  if (!state || !Number.isInteger(state.count)) throw new Error("The counter needs a host-owned state resource");
  return {
    state,
    label: __APPLICATION_LABEL__,
    add(amount) { state.count += amount; return state.count; },
    read() { return state.count; },
    async invoke(verb, input) { return this[verb](input); },
    async close() { state.closed = (state.closed ?? 0) + 1; },
  };
}
