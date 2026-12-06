import "./boot.js";

export const descriptor = {
  id: "fabric.run",
  contracts: [1],
  verbs: [{
    name: "run",
    description: "Run one job in this release.",
    input: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    output: {
      type: "object",
      required: ["id", "release"],
      properties: { id: { type: "string" }, release: { type: "string" } },
    },
  }],
};

export async function open() {
  return {
    async invoke(_verb, input) {
      return { id: input.id, release: __FABRIC_RELEASE_LABEL__ };
    },
    async run(job) {
      return { id: job.id, release: __FABRIC_RELEASE_LABEL__ };
    },
  };
}
