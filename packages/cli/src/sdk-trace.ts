import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { ApplicationError } from "@fabric/application/errors";
import { ReleaseRefused } from "@fabric/client/release/refusal";
import { parseReceipt } from "@fabric/contract";
import type { ArtifactTask } from "@fabric/contract";
import { readHistory, type Job } from "./jobs.ts";
import type { CapabilityAdvertisement } from "./sdk-capabilities.ts";
import { UsageError } from "./usage.ts";

export interface TraceProvider { readonly id?: string; readonly name: string }
export interface TraceError {
  readonly kind: "usage" | "refused" | "application" | "cancelled" | "other";
  /** A Fabric refusal or local application error code, never one a service chose. */
  readonly code?: string;
}
export type TraceOutcome = "succeeded" | "failed" | "refused" | "cancelled" | "returned" | "error";
export interface TraceExecution {
  readonly provider: TraceProvider;
  readonly backend?: string;
  /** How the CLI picked the provider and backend, from the job receipt. */
  readonly decided?: { readonly provider: string; readonly backend: string };
}

interface TraceBase { readonly call: string; readonly seq: number; readonly elapsedMs: number }

export type TaskTraceEvent = TraceBase & { readonly subject: "task"; readonly task: string } & (
  | { readonly phase: "requested" }
  | { readonly phase: "pinned"; readonly publisher: string; readonly artifactManifest: string;
      readonly contractVersion: number; readonly releaseProvider: TraceProvider }
  | { readonly phase: "planned"; readonly execution: NonNullable<ArtifactTask["execution"]>;
      readonly placement: "fleet" | "distributed" | "workspace"; readonly requires: readonly string[];
      readonly cpus?: number; readonly memoryMiB?: number; readonly image: boolean; readonly project: boolean; readonly workspace?: string }
  | { readonly phase: "dispatched"; readonly job: string }
  | { readonly phase: "settled"; readonly outcome: TraceOutcome; readonly job?: string; readonly exitCode?: number;
      readonly ranOn: readonly TraceExecution[]; readonly error?: TraceError });

export type ServiceTraceEvent = TraceBase & {
  readonly subject: "service";
  readonly operation: "create" | "attach" | "invoke" | "stream";
  readonly service: string;
  readonly host: string;
  readonly provider: TraceProvider;
  readonly verb?: string;
} & (
  | { readonly phase: "requested"; readonly capability?: string; readonly contractVersion?: number;
      /** For create and attach, the release the caller asked for. For calls, the release the host confirmed. */
      readonly release?: string }
  | { readonly phase: "settled"; readonly outcome: TraceOutcome; readonly release?: string; readonly items?: number; readonly error?: TraceError });

export type TraceEvent = TaskTraceEvent | ServiceTraceEvent;
/** Called synchronously with a frozen copy. A throw or rejection is ignored and never changes the call. */
export type TraceObserver = (event: TraceEvent) => unknown;

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type TaskStep = Without<TaskTraceEvent, keyof TraceBase | "subject" | "task">;
export type ServiceStep = Without<ServiceTraceEvent, keyof TraceBase | "subject" | "operation" | "service" | "host" | "provider" | "verb">;

function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) frozen(item);
    Object.freeze(value);
  }
  return value;
}

function tracer(observer: TraceObserver) {
  const call = randomUUID(), start = performance.now();
  let seq = 0;
  return (fields: Without<TraceEvent, keyof TraceBase>) => {
    try {
      const event = { call, seq: seq++, elapsedMs: Math.round((performance.now() - start) * 10) / 10, ...fields } as TraceEvent;
      const returned: unknown = observer(frozen(structuredClone(event)));
      if (returned instanceof Promise) returned.catch(() => {});
    } catch {}
  };
}

export function taskTracer(observer: TraceObserver, task: string) {
  const emit = tracer(observer);
  return (step: TaskStep) => emit({ subject: "task", task, ...step });
}

export function serviceTracer(observer: TraceObserver, fixed: Pick<ServiceTraceEvent, "operation" | "service" | "host" | "provider" | "verb">) {
  const emit = tracer(observer);
  return (step: ServiceStep) => emit({ subject: "service", ...fixed, ...step });
}

const localApplicationCodes = new Set(["contract-mismatch", "create-unresolved", "fabric-closed", "host-unavailable", "invalid-contract",
  "invalid-input", "invalid-output", "invalid-reference", "invalid-service", "observer-detached", "release-mismatch",
  "stream-closed", "stream-unsupported", "stream-busy", "service-in-use", "service-starting", "host-closed",
  "service-closed", "service-exists", "service-mismatch", "service-missing", "unknown-verb"]);

export function traceError(error: unknown, signal?: AbortSignal): { outcome: TraceOutcome; error: TraceError } {
  if (signal?.aborted) return { outcome: "cancelled", error: { kind: "cancelled" } };
  if (error instanceof ReleaseRefused) return { outcome: "refused", error: { kind: "refused", code: error.kind } };
  if (error instanceof UsageError) return { outcome: "refused", error: { kind: "usage" } };
  if (error instanceof ApplicationError) {
    return { outcome: "error", error: { kind: "application", ...(localApplicationCodes.has(error.code) && { code: error.code }) } };
  }
  return { outcome: "error", error: { kind: "other" } };
}

export function pinnedStep(match: CapabilityAdvertisement): TaskStep {
  return { phase: "pinned", publisher: match.publisher, artifactManifest: match.artifactManifest,
    contractVersion: match.contractVersion, releaseProvider: { id: match.providerId, name: match.providerName } };
}

export function plannedStep(task: ArtifactTask, resources: ArtifactTask, project: boolean, workspace?: string): TaskStep {
  const execution = task.execution ?? "guest";
  return { phase: "planned", execution, placement: execution === "workspace" ? "workspace" : execution === "span" ? "distributed" : "fleet",
    requires: [...task.requires ?? []], image: resources.image !== undefined, project,
    ...(resources.cpus !== undefined && { cpus: resources.cpus }), ...(resources.memoryMiB !== undefined && { memoryMiB: resources.memoryMiB }),
    ...(workspace !== undefined && { workspace }) };
}

const backends = new Set(["native-vm", "wasm", "process"]);

function recordedExecutions(job?: Job): TraceExecution[] {
  const receipt = parseReceipt(job?.receipt);
  if (receipt.ok) {
    const { provider, backend, decided } = receipt.value;
    return [{ provider: { id: provider.id, name: provider.name }, backend: backend.kind, decided: { ...decided } }];
  }
  const ranOn: TraceExecution[] = [];
  for (const { provider, backend } of job?.resources ?? []) {
    if (ranOn.some(item => item.provider.name === provider)) continue;
    ranOn.push({ provider: { name: provider }, ...(backend !== undefined && backends.has(backend) && { backend }) });
  }
  return ranOn;
}

async function recordedJob(home: string, id: string) {
  using store = await readHistory(home);
  return store?.find(id);
}

export async function settledStep(home: string, id: string | undefined, exitCode: number | null,
  failure?: ReturnType<typeof traceError>): Promise<TaskStep> {
  const job = id ? await recordedJob(home, id).catch(() => undefined) : undefined;
  const outcome = failure?.outcome ?? (!id || job?.state === "refused" ? "refused"
    : job?.state === "cancelled" ? "cancelled" : exitCode === 0 ? "succeeded" : "failed");
  return { phase: "settled", outcome, ranOn: recordedExecutions(job), ...(id && { job: id }),
    ...(failure && { error: failure.error }), ...(exitCode !== null && { exitCode }) };
}
