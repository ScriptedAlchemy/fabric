import { decodeJsonText, guestPlatform, parseGuestPlatform } from "@fabric/contract";
import type { GuestNetwork } from "@fabric/contract";

export interface ProviderPlan {
  id: string;
  name: string;
  verdict: "available" | "waiting" | "incompatible" | "unknown";
  why?: string;
  sampledAt?: number;
  platform?: `linux/${string}`;
  backend?: "wasm" | "native-vm";
  effectiveTimeoutMs?: number;
  /** How many jobs with this guest's requested size fit in the sampled offer. */
  availableJobs?: number;
  /** Root staging still needs an archive digest and size, even when the observed resources fit. */
  rootSizePending?: true;
}

/** What `fabric run --dry-run --json` reports. It never contains the command's arguments or environment. */
export interface RunPlan {
  program: string;
  mode: "local" | "portable" | "fleet" | "span";
  placement: string;
  members?: string[];
  reason: string;
  filesystem: string;
  files: { source: string; at: string; mode: "ro" | "rw" | "copy" }[];
  /** Access to the project at /workspace. Other mounts are listed in files. */
  access: "none" | "ro" | "rw" | "copy";
  outputs?: readonly string[];
  network: GuestNetwork;
  platform?: `linux/${string}`;
  timeoutMs?: number;
  deadlineMs?: number;
  verification: "unchecked" | "snapshot" | "unavailable";
  eligibility?: ProviderPlan[];
  warnings?: string[];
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

function platform(value: unknown, path: string) {
  const parsed = parseGuestPlatform(value);
  return parsed.ok ? guestPlatform(parsed.value) : invalid(path, "a guest platform");
}

function strings(value: unknown, path: string) {
  if (!Array.isArray(value)) invalid(path, "an array");
  return value.map((item: unknown, i: number) => text(item, `${path}[${i}]`));
}

function parseProvider(value: unknown, i: number): ProviderPlan {
  const path = `$.eligibility[${i}]`;
  const row = record(value, path, ["id", "name", "verdict"], {
    why: true, sampledAt: true, platform: true, backend: true, effectiveTimeoutMs: true, rootSizePending: true, availableJobs: true,
  });
  const verdict = oneOf(row.verdict, path + ".verdict", ["available", "waiting", "incompatible", "unknown"]);
  const { sampledAt } = row;
  const hasFit = verdict === "available" || row.platform !== undefined || row.backend !== undefined || row.effectiveTimeoutMs !== undefined;
  if (hasFit && verdict !== "available" && verdict !== "waiting") invalid(path, "no backend, platform or timeout for this verdict");
  if (row.rootSizePending !== undefined && (!hasFit || row.rootSizePending !== true)) invalid(path + ".rootSizePending", "true when a backend fits");
  const availableJobs = row.availableJobs === undefined || row.availableJobs === 0 ? row.availableJobs : count(row.availableJobs, path + ".availableJobs");
  if (availableJobs !== undefined && (row.rootSizePending === true || (availableJobs > 0 ? verdict !== "available" : verdict !== "waiting"))) {
    invalid(path + ".availableJobs", "a positive count when available or zero when waiting, for a guest without a root");
  }
  if (verdict !== "available" && !row.why) invalid(path + ".why", "present");
  if ((verdict !== "unknown" || sampledAt !== undefined) && (typeof sampledAt !== "number" || !Number.isFinite(sampledAt) || sampledAt < 0)) {
    invalid(path + ".sampledAt", "a nonnegative number");
  }
  return {
    id: text(row.id, path + ".id"), name: text(row.name, path + ".name"), verdict,
    ...(typeof sampledAt === "number" && { sampledAt }),
    ...(row.why !== undefined && { why: text(row.why, path + ".why") }),
    ...(hasFit && { platform: platform(row.platform, path + ".platform"),
      backend: oneOf(row.backend, path + ".backend", ["wasm", "native-vm"]),
      effectiveTimeoutMs: count(row.effectiveTimeoutMs, path + ".effectiveTimeoutMs") }),
    ...(row.rootSizePending === true && { rootSizePending: true }),
    ...(availableJobs !== undefined && { availableJobs }),
  };
}

export function parseRunPlan(output: string): RunPlan {
  const decoded = decodeJsonText(output);
  if (!decoded.ok) throw new Error(`Invalid run plan from the Fabric CLI: ${decoded.error.message}`);
  const plan = record(decoded.value, "$", ["program", "mode", "placement", "reason", "filesystem", "files", "access", "network", "requested", "tracked", "verification"],
    { cwd: true, members: true, platform: true, timeoutMs: true, deadlineMs: true, outputs: true, eligibility: true, warnings: true });
  const verification = oneOf(plan.verification, "$.verification", ["unchecked", "snapshot", "unavailable"]);
  const rows = plan.eligibility;
  if (verification === "unchecked" ? rows !== undefined : !Array.isArray(rows) || (rows.length > 0) !== (verification === "snapshot")) {
    invalid("$.eligibility", "provider rows matching the verification status");
  }
  if (plan.tracked !== true) invalid("$.tracked", "true");
  if (!Array.isArray(plan.files)) invalid("$.files", "an array");
  const members = plan.members === undefined ? undefined : strings(plan.members, "$.members");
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
    access: oneOf(plan.access, "$.access", ["none", "ro", "rw", "copy"]),
    ...(plan.outputs !== undefined && { outputs: strings(plan.outputs, "$.outputs") }),
    ...(plan.platform !== undefined && { platform: platform(plan.platform, "$.platform") }),
    ...(plan.timeoutMs !== undefined && { timeoutMs: count(plan.timeoutMs, "$.timeoutMs") }),
    ...(plan.deadlineMs !== undefined && { deadlineMs: count(plan.deadlineMs, "$.deadlineMs") }),
    verification,
    ...(Array.isArray(rows) && { eligibility: rows.map(parseProvider) }),
    ...(plan.warnings !== undefined && { warnings: strings(plan.warnings, "$.warnings") }),
    requested: {
      ...(requested.cpus !== undefined && { cpus: count(requested.cpus, "$.requested.cpus") }),
      ...(requested.memoryMiB !== undefined && { memoryMiB: count(requested.memoryMiB, "$.requested.memoryMiB") }),
    },
    ...(plan.cwd !== undefined && { cwd: text(plan.cwd, "$.cwd") }),
    tracked: true,
  };
}
