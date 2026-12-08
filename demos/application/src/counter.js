import { expose } from "@fabric/application/expose";
import { Counter } from "./api.js";

export { Counter };

export const { descriptor, open } = expose(Counter, ({ resources }) => {
  const state = resources.state;
  if (!state || !Number.isInteger(state.count)) throw new Error("The counter needs a host-owned state resource");
  return {
    state,
    label: __APPLICATION_LABEL__,
    add(amount) { state.count += amount; return state.count; },
    read() { return state.count; },
    async close() { state.closed = (state.closed ?? 0) + 1; },
  };
});
