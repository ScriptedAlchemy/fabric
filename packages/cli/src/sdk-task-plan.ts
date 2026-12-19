import { decodeJsonText } from "@fabric/contract";
import type { GuestNetwork } from "@fabric/contract";

/** What `fabric run --dry-run --json` reports. It never contains the command's arguments or environment. */
export interface RunPlan {
  program: string;
  mode: "local" | "portable" | "fleet" | "span";
  placement: string;
  members?: string[];
  reason: string;
  filesystem: string;
  files: { source: string; at: string; mode: "ro" | "rw" | "copy" }[];
  network: GuestNetwork;
  requested: { cpus?: number; memoryMiB?: number };
  cwd?: string;
  tracked: true;
}

type Fields = Record<string, unknown>;

function invalid(path: string, expected: string): never {
  throw new Error(`Invalid run plan from the Fabric CLI: ${path} must be ${expected}.`);
}

function record(value: unknown, path: string, required: readonly string[], optional: Fields = {}): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path, "an object");
  const fields = value as Fields;
  for (const key of Object.keys(fields)) if (!required.includes(key) && !Object.hasOwn(optional, key)) invalid(`${path}.${key}`, "absent");
  for (const key of required) if (!Object.hasOwn(fields, key)) invalid(`${path}.${key}`, "present");
  return fields;
}

function text(value: unknown, path: string) {
  return typeof value === "string" ? value : invalid(path, "a string");
}

function oneOf<const T extends string>(value: unknown, path: string, choices: readonly T[]): T {
  return choices.find(choice => choice === value) ?? invalid(path, choices.join(" or "));
}

function count(value: unknown, path: string) {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : invalid(path, "a positive integer");
}

export function parseRunPlan(output: string): RunPlan {
  const decoded = decodeJsonText(output);
  if (!decoded.ok) throw new Error(`Invalid run plan from the Fabric CLI: ${decoded.error.message}`);
  const plan = record(decoded.value, "$", ["program", "mode", "placement", "reason", "filesystem", "files", "network", "requested", "tracked"],
    { cwd: true, members: true });
  if (plan.tracked !== true) invalid("$.tracked", "true");
  if (!Array.isArray(plan.files)) invalid("$.files", "an array");
  if (plan.members !== undefined && !Array.isArray(plan.members)) invalid("$.members", "an array");
  const members = plan.members?.map((member: unknown, i: number) => text(member, `$.members[${i}]`));
  const requested = record(plan.requested, "$.requested", [], { cpus: true, memoryMiB: true });
  return {
    program: text(plan.program, "$.program"),
    mode: oneOf(plan.mode, "$.mode", ["local", "portable", "fleet", "span"]),
    placement: text(plan.placement, "$.placement"),
    ...(members && { members }),
    reason: text(plan.reason, "$.reason"),
    filesystem: text(plan.filesystem, "$.filesystem"),
    files: plan.files.map((value: unknown, i: number) => {
      const file = record(value, `$.files[${i}]`, ["source", "at", "mode"]);
      return { source: text(file.source, `$.files[${i}].source`), at: text(file.at, `$.files[${i}].at`),
        mode: oneOf(file.mode, `$.files[${i}].mode`, ["ro", "rw", "copy"]) };
    }),
    network: oneOf(plan.network, "$.network", ["isolated", "direct"]),
    requested: {
      ...(requested.cpus !== undefined && { cpus: count(requested.cpus, "$.requested.cpus") }),
      ...(requested.memoryMiB !== undefined && { memoryMiB: count(requested.memoryMiB, "$.requested.memoryMiB") }),
    },
    ...(plan.cwd !== undefined && { cwd: text(plan.cwd, "$.cwd") }),
    tracked: true,
  };
}
