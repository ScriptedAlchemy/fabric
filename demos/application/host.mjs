import { randomUUID } from "node:crypto";
import { createInstance } from "@module-federation/runtime";
import { fabricRemotes } from "@fabric/client";
import { createApplicationLoader, createLocalApplicationHost } from "@fabric/application";

/** This bootstrap is trusted local code. Only admitted releases supply services. */
export async function createDemoHost({ id, directory, cache, pins, state = { count: 0 } }) {
  const gate = fabricRemotes({ cache, pins });
  createInstance({ name: `application_${id}_${randomUUID().replaceAll("-", "")}`, remotes: [], plugins: [gate] });
  await gate.adopt(directory);
  const host = createLocalApplicationHost({ id, load: createApplicationLoader(gate), resources: { state } });
  return { host, gate, state };
}

// Worker bootstrap API: data contains paths and pins, not executable code or resources.
export async function createHost(data) {
  return (await createDemoHost(data)).host;
}
