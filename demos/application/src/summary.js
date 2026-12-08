import { expose } from "@fabric/application/expose";
import { Summary } from "./api.js";

export { Summary };

export const { descriptor, open } = expose(Summary, ({ dependencies }) => {
  const counter = dependencies.counter;
  if (!counter || typeof counter.read !== "function") throw new Error("The summary needs a counter dependency");
  return {
    counter,
    async read() { return { count: await counter.read(null), release: __APPLICATION_LABEL__ }; },
  };
});
