export declare const brand: unique symbol;

export type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Open string-keyed dictionaries make a missing lookup explicit. */
export type Dictionary<T> = Readonly<Partial<Record<string, T>>>;

type UnionKeys<U> = U extends unknown ? keyof U : never;
type CloseArm<Arm, Keys extends PropertyKey> = Arm & {
  readonly [K in Exclude<Keys, keyof Arm>]?: never;
};
type DistributeClose<U, Keys extends PropertyKey> = U extends unknown ? CloseArm<U, Keys> : never;
/** Each arm of a union forbids every named field that belongs to another arm. */
export type CloseUnion<U> = DistributeClose<U, UnionKeys<U>>;

export type ProviderId = Brand<string, "ProviderId">;
export type PublisherId = Brand<string, "PublisherId">;
export type Sha256 = Brand<string, "Sha256">;
export type JobId = Brand<string, "JobId">;
export type WorkspaceName = Brand<string, "WorkspaceName">;
export type WorkspacePath = Brand<`/workspace/${string}`, "WorkspacePath">;
export type ExportName = Brand<string, "ExportName">;
export type ReleaseName = Brand<`fabric_${string}`, "ReleaseName">;

export interface ParseError {
  readonly kind: "parse-error";
  readonly code: "invalid-type" | "invalid-value" | "missing-field" | "unexpected-field";
  readonly path: string;
  readonly message: string;
}

export type ParseResult<T> = CloseUnion<
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ParseError }
>;

export interface NativeVmBackend {
  readonly kind: "native-vm";
  readonly cost: "native";
  readonly hypervisor: "vz" | "kvm";
  readonly nativeLinuxImage: Sha256;
}

export interface WasmBackend {
  readonly kind: "wasm";
  readonly cost: "emulated";
  readonly wasmKernel: Sha256;
  readonly jit: boolean;
}

export interface ProcessBackend {
  readonly kind: "process";
  readonly cost: "host-user";
  readonly user: string;
}

export type Backend = CloseUnion<NativeVmBackend | WasmBackend | ProcessBackend>;
export type BackendKind = Backend["kind"];
export type BackendCost = Backend["cost"];

export interface Mount {
  readonly export: ExportName;
  readonly at: `/${string}`;
  readonly mode: "ro" | "rw";
}

interface SingleMachineFields {
  readonly hosts?: never;
  readonly peers?: never;
  readonly members?: never;
  readonly ids?: never;
  readonly reserve?: never;
}

export type GuestPlacement = CloseUnion<
  | (SingleMachineFields & { readonly kind: "here" })
  | (SingleMachineFields & { readonly kind: "any" })
  | (SingleMachineFields & { readonly kind: "provider"; readonly id: ProviderId })
>;

export interface BinaryInput {
  readonly base64: string;
}

interface JobCommon extends SingleMachineFields {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Dictionary<string>;
  readonly input?: string | BinaryInput;
  readonly cpus?: number;
  readonly timeoutMs?: number;
  readonly signal?: never;
}

export interface GuestJob extends JobCommon {
  readonly isolation: "guest";
  readonly where: GuestPlacement;
  readonly backend?: "native-vm" | "wasm";
  readonly memoryMiB?: number;
  readonly cwd?: string;
  readonly user?: string | number;
  readonly mounts?: readonly Mount[];
}

export interface ProcessJob extends JobCommon {
  readonly isolation: "process";
  readonly where: SingleMachineFields & { readonly kind: "workspace"; readonly cwd: WorkspacePath };
  readonly mounts?: never;
  readonly backend?: never;
  readonly memoryMiB?: never;
  readonly user?: never;
}

export type Job = CloseUnion<GuestJob | ProcessJob>;
export type GuestJobInit = Omit<GuestJob, "input"> & {
  readonly input?: GuestJob["input"] | Uint8Array;
};
export type ProcessJobInit = Omit<ProcessJob, "input"> & {
  readonly input?: ProcessJob["input"] | Uint8Array;
};
export class PlacedGuestJob {
  #authority = true;

  constructor(job: GuestJob, provider: ProviderId) {
    Object.assign(this, job, { provider, where: { kind: "provider", id: provider } });
  }
}

export interface PlacedGuestJob extends Omit<GuestJob, "where"> {
  readonly where: SingleMachineFields & { readonly kind: "provider"; readonly id: ProviderId };
  readonly provider: ProviderId;
}

export class PlacedProcessJob {
  #authority = true;

  constructor(job: ProcessJob, provider: ProviderId) {
    Object.assign(this, job, { provider });
  }
}

export interface PlacedProcessJob extends ProcessJob {
  readonly provider: ProviderId;
}

export type PlacedJob = PlacedGuestJob | PlacedProcessJob;

export interface JobTimings {
  readonly queuedMs: number;
  readonly bootMs: number;
  readonly execMs: number;
  readonly stopMs: number;
}

export interface JobDecisions {
  readonly provider: "pinned" | "workspace-owner" | "first-fit";
  readonly backend: "pinned" | "provider-rule";
}

interface ReceiptCommon {
  readonly job: JobId;
  readonly provider: { readonly id: ProviderId; readonly name: string };
  readonly timings: JobTimings;
  readonly decided: JobDecisions;
}

export interface GuestReceipt extends ReceiptCommon {
  readonly kind: "guest";
  readonly backend: NativeVmBackend | WasmBackend;
  /** Observed inside the guest. These values never repeat the job request. */
  readonly placement: {
    readonly onlineCpus: number;
    readonly cpuList: string;
    readonly memoryMiB: number;
  };
  /** Present when the provider rule preferred native-vm and ran the job in Wasm instead. */
  readonly fallback?: { readonly from: "native-vm"; readonly why: string };
}

export interface ProcessReceipt extends ReceiptCommon {
  readonly kind: "process";
  readonly backend: ProcessBackend;
  readonly cwd: WorkspacePath;
  readonly placement?: never;
}

export type Receipt = CloseUnion<GuestReceipt | ProcessReceipt>;

export type Refusal = CloseUnion<
  | {
      readonly kind: "no-fit";
      readonly providers: readonly {
        readonly name: string;
        readonly state: string;
        readonly why: string;
        readonly fix?: string;
      }[];
    }
  | { readonly kind: "no-owner"; readonly cwd: string; readonly workspaces: readonly WorkspacePath[] }
  | {
      readonly kind: "backend-unavailable";
      readonly backend: BackendKind;
      readonly why: string;
      readonly fix?: string;
    }
  | { readonly kind: "mount-denied"; readonly export: ExportName; readonly why: string }
  | {
      readonly kind: "ambiguous-owner";
      readonly workspace: WorkspaceName;
      readonly providers: readonly ProviderId[];
    }
  | {
      readonly kind: "owner-unavailable";
      readonly workspace: WorkspaceName;
      readonly provider: ProviderId;
      readonly state: "code-untrusted" | "incompatible" | "unreachable";
      readonly why: string;
    }
  | {
      readonly kind: "provider-mismatch";
      readonly pinned: ProviderId;
      readonly requested: ProviderId;
    }
>;

export interface CapturedOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: { readonly stdout: boolean; readonly stderr: boolean };
}

export interface OutputCapture {
  append(stream: "stdout" | "stderr", chunk: string | Uint8Array): void;
  finish(): CapturedOutput;
}

export type JobOutcome = CloseUnion<
  | (CapturedOutput & {
      readonly status: "done";
      readonly exitCode: number;
      readonly receipt: Receipt;
      readonly signal?: never;
    })
  | (CapturedOutput & {
      readonly status: "killed";
      readonly signal: string;
      readonly receipt: Receipt;
      readonly exitCode?: never;
    })
  | { readonly status: "refused"; readonly reason: Refusal }
  | { readonly status: "lost"; readonly provider: ProviderId; readonly reason: string }
  /** Dispatch may have started. Fabric never replays this outcome automatically. */
  | { readonly status: "unknown"; readonly reason: string; readonly provider?: ProviderId }
>;

export type JobEvent = CloseUnion<
  | { readonly type: "accepted"; readonly job: JobId; readonly provider: ProviderId }
  | { readonly type: "booted"; readonly backend: Backend }
  | { readonly type: "output"; readonly stream: "stdout" | "stderr"; readonly chunk: BinaryInput }
  | { readonly type: "stopped" }
>;

export interface ProviderCapabilities {
  readonly schema: 1;
  readonly id: ProviderId;
  readonly name: string;
  readonly platform: string;
  readonly release: {
    readonly name: ReleaseName;
    readonly publisher: PublisherId;
    readonly version: string;
    readonly artifactManifest: Sha256;
  };
  readonly contracts: Dictionary<readonly number[]>;
  readonly backends: readonly Backend[];
  readonly unavailable: readonly {
    readonly kind: BackendKind;
    readonly why: string;
    readonly fix?: string;
  }[];
  readonly limits: {
    readonly cores: number;
    readonly capacitySlots: number;
    readonly maxGuestMemoryMiB: number;
    readonly maxSeconds: number;
  };
  readonly workspaces: readonly WorkspaceName[];
}

export interface Offer {
  readonly provider: ProviderId;
  readonly freeCores: number;
  readonly freeSlots: number;
  /** The lower of the remaining guest budget and live host headroom. */
  readonly freeMemoryMiB: number;
  /** Remaining declared guest RAM budget, when the provider reports live headroom separately. */
  readonly freeGuestBudgetMiB?: number;
  readonly at: number;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };

interface SchemaCommon {
  readonly nullable?: boolean;
}

export type JsonSchema = CloseUnion<
  | (SchemaCommon & {
      readonly type: "object";
      readonly properties?: Dictionary<JsonSchema>;
      readonly required?: readonly string[];
      readonly items?: never;
      readonly enum?: never;
    })
  | (SchemaCommon & {
      readonly type: "string" | "number" | "integer" | "boolean";
      readonly properties?: never;
      readonly required?: never;
      readonly items?: never;
      readonly enum?: never;
    })
  | (SchemaCommon & {
      readonly type: "array";
      readonly items: JsonSchema;
      readonly properties?: never;
      readonly required?: never;
      readonly enum?: never;
    })
  | (SchemaCommon & {
      readonly type?: never;
      readonly enum: readonly string[];
      readonly properties?: never;
      readonly required?: never;
      readonly items?: never;
    })
>;

export interface CapabilityVerb {
  readonly name: string;
  readonly description: string;
  readonly input: JsonSchema;
  readonly output: JsonSchema;
}

export interface CapabilityDescriptor {
  readonly id: string;
  readonly contracts: readonly number[];
  readonly verbs: readonly [CapabilityVerb, ...CapabilityVerb[]];
}

export interface ArtifactFile {
  readonly path: string;
  readonly sha256: Sha256;
  readonly bytes: number;
}

export interface ArtifactCapability {
  readonly expose: string;
  readonly contracts: readonly number[];
}

export interface ArtifactManifest {
  readonly schema: 1;
  readonly publisher: PublisherId;
  readonly files: readonly ArtifactFile[];
  readonly capabilities: Dictionary<ArtifactCapability>;
  readonly kernels: readonly Sha256[];
}

export interface OpenedCapability {
  invoke(verb: string, input: unknown): Promise<unknown>;
}

export interface CapabilityRequestInit {
  readonly method?: string;
  readonly headers?: Dictionary<string>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
}

export interface CapabilityResponse {
  readonly status: number;
  readonly headers: Dictionary<string>;
  readonly body: AsyncIterable<Uint8Array>;
  lines(): AsyncIterable<string>;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface CapabilityContext {
  readonly provider: ProviderCapabilities;
  readonly contractVersion: number;
  /** Bound to this provider's origin and identity. It carries no credential value. */
  readonly request: (
    path: `/v1/${string}`,
    init?: CapabilityRequestInit,
  ) => Promise<CapabilityResponse>;
  readonly signal: AbortSignal;
}

export interface CapabilityModule<C extends OpenedCapability = OpenedCapability> {
  readonly descriptor: CapabilityDescriptor;
  open(context: CapabilityContext): Promise<C>;
}

export interface RunCapability extends OpenedCapability {
  offer(): Promise<Offer>;
  run(
    job: PlacedJob,
    options?: { readonly signal?: AbortSignal; readonly onEvent?: (event: JobEvent) => void },
  ): Promise<JobOutcome>;
}

export interface FilesCapability extends OpenedCapability {
  grant(name: ExportName, mode: "ro" | "rw", job: JobId): Promise<MountGrant>;
  mount(grant: MountGrant): Promise<GuestFilesystem>;
}

export interface MountGrant {
  readonly export: ExportName;
  readonly mode: "ro" | "rw";
  readonly job: JobId;
  readonly exporter: ProviderId;
  readonly url: string;
  readonly token: string;
  readonly expiresAt: number;
}

/** Only the guest package creates and consumes this opaque handle. */
export type GuestFilesystem = Brand<object, "GuestFilesystem">;

export interface Checkpoint {
  readonly bytes: Uint8Array;
  readonly wasmKernel: Sha256;
}

export interface Guest extends AsyncDisposable {
  exec(
    command: string,
    args?: readonly string[],
    options?: { input?: string | Uint8Array; signal?: AbortSignal },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  mount(at: string, filesystem: GuestFilesystem): Promise<void>;
  checkpoint(): Promise<Checkpoint>;
}

export interface FilesystemExport extends AsyncDisposable {
  readonly name: ExportName;
  readonly directory: string;
  readonly mode: "ro" | "rw";
}

export interface MachineCapability extends OpenedCapability {
  run(
    job: GuestJob & { readonly where: { readonly kind: "here" } },
    onEvent?: (event: JobEvent) => void,
  ): Promise<JobOutcome>;
  boot(options?: {
    cpus?: number;
    memoryMiB?: number;
    restore?: Checkpoint;
    signal?: AbortSignal;
  }): Promise<Guest>;
}

export interface CapabilityMap {
  "fabric.run": RunCapability;
  "fabric.files": FilesCapability;
  "fabric.machine": MachineCapability;
}

export const TRUST_SCOPES = ["code", "guest-jobs", "workspace-commands", "files"] as const;
export type TrustScope = (typeof TRUST_SCOPES)[number];

export type Preset = "local" | "fleet" | "workspace" | "portable";

export interface PresetDefinition {
  readonly name: Preset;
  readonly placement: "here" | "any-ready-provider" | "workspace-owner" | "here-or-browser";
  readonly backend: "native-vm-if-available-else-wasm" | "process" | "wasm";
  readonly isolation: "guest" | "process";
  readonly cpus: "free-clamped" | "one" | "owner-free-per-slot" | "hardware-clamped";
  readonly memory: "2048-mib" | "host";
  readonly selectedBy: readonly string[];
}

export const PRESETS: Readonly<Record<Preset, PresetDefinition>> = {
  local: {
    name: "local",
    placement: "here",
    backend: "native-vm-if-available-else-wasm",
    isolation: "guest",
    cpus: "free-clamped",
    memory: "2048-mib",
    selectedBy: ["fabric run"],
  },
  fleet: {
    name: "fleet",
    placement: "any-ready-provider",
    backend: "native-vm-if-available-else-wasm",
    isolation: "guest",
    cpus: "one",
    memory: "2048-mib",
    selectedBy: ["fabric batch", "fabric run --preset fleet"],
  },
  workspace: {
    name: "workspace",
    placement: "workspace-owner",
    backend: "process",
    isolation: "process",
    cpus: "owner-free-per-slot",
    memory: "host",
    selectedBy: ["fabric shell"],
  },
  portable: {
    name: "portable",
    placement: "here-or-browser",
    backend: "wasm",
    isolation: "guest",
    cpus: "hardware-clamped",
    memory: "2048-mib",
    selectedBy: ["the browser", "fabric run --preset portable"],
  },
};

export interface ContractIncompatibility {
  readonly kind: "incompatible-contract";
  readonly older: "ours" | "theirs" | "unknown";
  readonly ours: readonly number[];
  readonly theirs: readonly number[];
}

export type NegotiationResult = CloseUnion<
  | { readonly ok: true; readonly version: number }
  | { readonly ok: false; readonly error: ContractIncompatibility | ParseError }
>;

export type ProviderView = CloseUnion<
  | {
      readonly state: "ready";
      readonly capabilities: ProviderCapabilities;
      readonly offer: Offer;
      readonly seenVia: "self" | "lan" | "seed" | "provider";
    }
  | {
      readonly state: "code-untrusted";
      readonly capabilities: ProviderCapabilities;
      readonly publisher: PublisherId;
    }
  | {
      readonly state: "incompatible";
      readonly capabilities: ProviderCapabilities;
      readonly capability: string;
      readonly reason: ContractIncompatibility;
    }
  | {
      readonly state: "unreachable";
      readonly id: ProviderId;
      readonly name: string;
      readonly lastSeen: number;
      /** Workspace claims captured in the last usable view, if one was seen. */
      readonly workspaces?: readonly WorkspaceName[];
      readonly why: string;
      readonly fix?: string;
    }
>;

export type ReadyProviderView = Extract<ProviderView, { readonly state: "ready" }>;

export interface ProviderPool extends AsyncDisposable {
  list(): readonly ProviderView[];
  watch(signal?: AbortSignal): AsyncIterable<ProviderView>;
  capability<K extends keyof CapabilityMap>(id: ProviderId, capability: K): Promise<CapabilityMap[K]>;
  capability(id: ProviderId, capability: string): Promise<OpenedCapability>;
  schedule(
    jobs: readonly Job[],
    options?: { signal?: AbortSignal; onEvent?: (index: number, event: JobEvent) => void },
  ): AsyncIterable<{ readonly index: number; readonly outcome: JobOutcome }>;
  scheduleOn(
    provider: ReadyProviderView,
    jobs: readonly Job[],
    options?: { signal?: AbortSignal; onEvent?: (index: number, event: JobEvent) => void },
  ): AsyncIterable<{ readonly index: number; readonly outcome: JobOutcome }>;
}

export interface RunOptions extends Omit<GuestJob, "command" | "args" | "isolation" | "where" | "signal"> {
  readonly preset?: Exclude<Preset, "workspace">;
  readonly on?: ProviderId;
  readonly signal?: AbortSignal;
}

export interface Fabric extends AsyncDisposable {
  readonly pool: ProviderPool;
  run(command: string, args?: readonly string[], options?: RunOptions): Promise<JobOutcome>;
  batch(
    jobs: readonly Job[],
    options?: { signal?: AbortSignal },
  ): AsyncIterable<{ readonly index: number; readonly outcome: JobOutcome }>;
  shell(options?: { cwd?: WorkspacePath }): Promise<ShellSession>;
  share(directory: string, options: { as: ExportName; mode?: "ro" | "rw" }): Promise<FilesystemExport>;
}

export interface ShellSession extends AsyncDisposable {
  readonly cwd: WorkspacePath | undefined;
  cd(path: string): void;
  start(line: string): {
    readonly id: number;
    readonly outcome: Promise<JobOutcome>;
    cancel(): Promise<void>;
  };
  jobs(): readonly { readonly id: number; readonly line: string; readonly provider: ProviderId }[];
}
