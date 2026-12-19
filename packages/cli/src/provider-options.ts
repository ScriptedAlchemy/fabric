import { isIPv4 } from "node:net";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ParseArgsOptionsConfig } from "node:util";
import { membershipName } from "@fabric/contract/membership";
import { providerMemoryBudget } from "@fabric/provider/memory-budget";
import { defaultWorkDiskMiB, parseWorkDiskMiB } from "@fabric/guest/work-disk";
import { duration } from "./usage.ts";

/** Flags shared by `fabric up` and `fabric join`. `fabric service install` records the same set. */
export const providerFlagOptions = {
  "fabric-name": { type: "string" },
  name: { type: "string" },
  listen: { type: "string" },
  "publish-task": { type: "string", multiple: true },
  "publish-release": { type: "string", multiple: true },
  "application-host": { type: "string" },
  workspace: { type: "string", multiple: true },
  "no-announce": { type: "boolean" },
  "invite-file": { type: "string" },
  "memory-budget-mib": { type: "string" },
  "memory-floor-mib": { type: "string" },
  "max-runtime": { type: "string" },
  "max-jobs": { type: "string" },
  "work-disk-mib": { type: "string" },
  "allow-guest-network": { type: "boolean" },
} satisfies ParseArgsOptionsConfig;

/** Validate the endpoint without probing interfaces or opening a listener. */
export function parseProviderListen(value: string) {
  const match = /^([^:]+):(\d+)$/.exec(value);
  const host = match?.[1];
  const port = Number(match?.[2]);
  if (!host || (host !== "tailnet" && !isIPv4(host)) || !Number.isSafeInteger(port) || port > 65535) throw new Error("--listen requires IPv4:PORT or tailnet:PORT");
  return { host, port };
}

/** Installation and startup accept the same options before writing configuration or identity state. */
export function parseProviderOptions(command: "up" | "join", args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: providerFlagOptions });
  const runtimeMs = duration("max-runtime", values["max-runtime"] ?? "1h");
  if (runtimeMs % 1000 !== 0) {
    throw new Error("--max-runtime needs a whole number of seconds.");
  }
  const cap = values["max-jobs"];
  const maxJobs = cap === undefined ? undefined : Number(cap);
  if (cap !== undefined && (!/^\d+$/.test(cap) || !Number.isSafeInteger(maxJobs) || maxJobs! < 1)) {
    throw new Error("--max-jobs must be a positive integer");
  }
  const memoryBudgetMiB = providerMemoryBudget(values["memory-budget-mib"] === undefined ? undefined : Number(values["memory-budget-mib"]));
  const floor = values["memory-floor-mib"];
  const memoryFloorMiB = floor === undefined ? undefined : Number(floor);
  if (floor !== undefined && (!/^\d+$/.test(floor) || !Number.isSafeInteger(memoryFloorMiB))) {
    throw new Error("--memory-floor-mib must be a non-negative integer");
  }
  const workDiskMiB = values["work-disk-mib"] === undefined ? defaultWorkDiskMiB() : parseWorkDiskMiB(values["work-disk-mib"], "--work-disk-mib");
  if ((command === "up" && values["invite-file"] !== undefined) || (command === "join" && values["fabric-name"] !== undefined)) {
    throw new Error("Use an invite to choose the fabric when joining");
  }
  if (parseProviderListen(values.listen ?? "0.0.0.0:0").host === "tailnet") values["no-announce"] = true;
  const name = membershipName(values.name ?? hostname().split(".")[0]);
  if (values["fabric-name"] !== undefined) membershipName(values["fabric-name"]);
  const pairs = (values.workspace ?? []).map(spec => {
    const at = spec.indexOf("=");
    if (at < 1 || at === spec.length - 1) throw new Error("--workspace requires NAME=DIR");
    return [membershipName(spec.slice(0, at)), resolve(spec.slice(at + 1))];
  });
  const workspaces: Record<string, string> = Object.fromEntries(pairs);
  if (Object.keys(workspaces).length !== pairs.length) throw new Error("Each workspace name may be configured once");
  return { values, maxSeconds: runtimeMs / 1000, maxJobs, memoryBudgetMiB, memoryFloorMiB, workDiskMiB, name, workspaces };
}
