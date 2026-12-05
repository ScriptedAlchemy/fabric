export { FabricUnavailableError } from "@fabric/guest/errors";
import { FabricUnavailableError } from "@fabric/guest/errors";

export function distributedSnapshotError() {
  return new FabricUnavailableError("distributed-checkpoint", "commit and hold callbacks require a coordinated clock update on every fabric host");
}
