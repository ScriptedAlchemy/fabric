export const descriptor = {
  id: "demo.summary", contracts: [1],
  verbs: [{
    name: "read", description: "Read through the bound counter dependency",
    input: { type: "object", nullable: true },
    output: { type: "object", required: ["count", "release"], properties: {
      count: { type: "integer" }, release: { type: "string" },
    } },
  }],
};

export function open({ dependencies }) {
  const counter = dependencies.counter;
  if (!counter || typeof counter.read !== "function") throw new Error("The summary needs a counter dependency");
  return {
    counter,
    async read() { return { count: await counter.read(null), release: __APPLICATION_LABEL__ }; },
    async invoke(verb, input) { return this[verb](input); },
  };
}
