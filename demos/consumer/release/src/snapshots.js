import "./boot.js";

export const descriptor = {
  id: "acme.snapshots",
  contracts: [1],
  verbs: [{
    name: "create",
    description: "Create a snapshot.",
    input: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
    output: {
      type: "object",
      required: ["name", "release"],
      properties: { name: { type: "string" }, release: { type: "string" } },
    },
  }],
};

export async function open() {
  return {
    async invoke(_verb, input) {
      return { name: input.name, release: __FABRIC_RELEASE_LABEL__ };
    },
  };
}
