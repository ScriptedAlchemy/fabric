import type { FabricRemoteGate } from "@fabric/client";
import type { ApplicationModuleLoader } from "./types.ts";

/** Uses the existing pin, byte-verification and share-scope gate for every open. */
export function createApplicationLoader(gate: Pick<FabricRemoteGate, "open">): ApplicationModuleLoader {
  return (request, context) => gate.open({
    capability: request.capability,
    ...(request.release === undefined ? {} : { release: request.release }),
    ...(request.contractVersion === undefined ? {} : { contractVersion: request.contractVersion }),
  }, {
    signal: context.signal,
    waitForCleanup: true,
    context: {
      resources: context.resources,
      dependencies: context.dependencies,
      ...(context.configuration === undefined ? {} : { configuration: context.configuration }),
    },
  });
}
