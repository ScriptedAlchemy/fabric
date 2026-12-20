import { isAbsolute } from "node:path";
import { fleetActivity } from "../activity.ts";
import type { SourceActivity } from "../activity.ts";
import { readHistory } from "../jobs.ts";
import type { Job } from "../jobs.ts";
import { status } from "../status.ts";
import { storageOverview } from "../storage.ts";

export type { Job } from "../jobs.ts";

export interface Control {
  /** Current enrollment names, IDs and availability. A provider's identity is independent of a release pin. */
  status(): ReturnType<typeof status>;
  /** Authorized live summaries from other enrolled submitting homes. */
  activity(signal?: AbortSignal): Promise<SourceActivity[]>;
  jobs(): Promise<Job[]>;
  inspect(id: string): Promise<Job>;
  /** Combined output retained by the submitter. Check the job's clipped flag before parsing it. */
  logs(id: string): Promise<Buffer>;
  storage(): ReturnType<typeof storageOverview>;
}

/** Bind a trusted Node host to one local Fabric home. Each call reads a fresh snapshot. */
export function openControl(options: { home: string }): Control {
  const home = options?.home;
  if (typeof home !== "string" || !isAbsolute(home) || home.includes("\0")) {
    throw new TypeError("Provide an absolute path to the local Fabric home.");
  }
  return {
    status: () => status(home),
    activity: signal => fleetActivity(home, signal ? { signal } : {}),
    storage: () => storageOverview(home),
    async jobs() {
      using store = await readHistory(home);
      return store?.list() ?? [];
    },
    async inspect(id) {
      using store = await readHistory(home);
      if (!store) throw new Error("No matching job.");
      return store.find(id);
    },
    async logs(id) {
      using store = await readHistory(home);
      if (!store) throw new Error("No matching job.");
      return store.logs(id);
    },
  };
}
