import type { ParseArgsOptionsConfig } from "node:util";

/** Flags shared by `fabric up` and `fabric join`. `fabric service install` records the same set. */
export const providerFlagOptions = {
  "fabric-name": { type: "string" },
  name: { type: "string" },
  listen: { type: "string" },
  "publish-release": { type: "string", multiple: true },
  "application-host": { type: "string" },
  workspace: { type: "string", multiple: true },
  "no-announce": { type: "boolean" },
  "invite-file": { type: "string" },
  "memory-budget-mib": { type: "string" },
  "memory-floor-mib": { type: "string" },
  "max-jobs": { type: "string" },
} satisfies ParseArgsOptionsConfig;
