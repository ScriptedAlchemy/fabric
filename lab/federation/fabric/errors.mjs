export { FabricUnavailableError } from "../../../federation/fabric/errors.mjs";
import { FabricUnavailableError } from "../../../federation/fabric/errors.mjs";

export function distributedSnapshotError() {
  return new FabricUnavailableError("distributed-checkpoint", "commit and hold callbacks require a coordinated clock update on every fabric host");
}
