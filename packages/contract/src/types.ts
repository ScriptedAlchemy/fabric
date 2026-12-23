import type { JobTransfer } from "./transfer.ts";
import type { GuestRootOffer, JobRoot } from "./guest-root.ts";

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
export type JobInputName = Brand<string, "JobInputName">;
export type ExportSnapshotId = Brand<string, "ExportSnapshotId">;
export type ReleaseName = Brand<`fabric_${string}`, "ReleaseName">;
/** An instruction set as Linux container platforms name it, such as amd64 or arm64. */
export type GuestArchitecture = Brand<string, "GuestArchitecture">;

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
  /** The guest sees a change that another guest finished on this export at its next lookup, stat or read. */
  readonly coherent?: true;
  /** The sealed version to mount read-only. */
  readonly snapshot?: ExportSnapshotId;
}

export type GuestPlacement = CloseUnion<
  | { readonly kind: "here" }
  | { readonly kind: "any" }
  | { readonly kind: "provider"; readonly id: ProviderId }
>;

export interface BinaryInput {
  readonly base64: string;
}

/** Guests are isolated when no network mode is specified. */
export type GuestNetwork = "isolated" | "direct";

interface JobCommon {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Dictionary<string>;
  readonly input?: string | BinaryInput;
  readonly cpus?: number;
  readonly timeoutMs?: number;
}

export interface GuestJob extends JobCommon {
  readonly isolation: "guest";
  readonly where: GuestPlacement;
  readonly backend?: "native-vm" | "wasm";
  readonly network?: GuestNetwork;
  readonly memoryMiB?: number;
  readonly cwd?: string;
  readonly user?: string | number;
  readonly mounts?: readonly Mount[];
  readonly root?: JobRoot;
  readonly workspaceEdits?: readonly { readonly path: string; readonly base64: string }[];
  readonly workspaceChanges?: readonly string[];
  /** Mounts a writable overlay over the job's one read-only /workspace export. Its writes stay on the VM's work disk. */
  readonly workspaceOverlay?: true;
  /**
   * Mounts the provider's machine store read-write at machineStoreAt in a native VM. It outlives the guest, and every
   * job that asks for it on this machine can change it, so only a guest that keeps its commands away from it may ask.
   */
  readonly machineStore?: true;
  /** Runs the job in a native VM on a provider of this instruction set. A root's programs run only on their own. */
  readonly architecture?: GuestArchitecture;
  /**
   * Names the job's project and runs it in the guest that the provider keeps for this submitter, project and root,
   * beside their other jobs and apart from them. `cpus` and `memoryMiB` are the job's limits. Without `cwd` it starts
   * in its user's home directory.
   */
  readonly standing?: string;
}

export interface ProcessJob extends JobCommon {
  readonly isolation: "process";
  readonly where: { readonly kind: "workspace"; readonly cwd: WorkspacePath };
  readonly mounts?: never;
  readonly root?: never;
  readonly architecture?: never;
  readonly backend?: never;
  readonly network?: never;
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
export interface JobTimings {
  /** Local CLI process start to guest command dispatch (Wasm) or agent start report (native). */
  readonly startupMs?: number;
  /** Scheduled fleet guests measure from queue entry through the admission reply. Zero without a scheduler. */
  readonly queuedMs: number;
  readonly bootMs: number;
  readonly execMs: number;
  readonly stopMs: number;
}

/** Completed export-file payload bytes observed by one guest job. */
export interface GuestFilesystemPayload {
  readonly readBytes: number;
  readonly writeBytes: number;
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
  readonly transfers: readonly JobTransfer[];
  /** Output bytes the provider dropped because the job stopped before the submitter took them. */
  readonly undelivered?: { readonly stdout: number; readonly stderr: number };
}

/** One file a job reads at /fabric/inputs/NAME. Its bytes travel apart from the job record. */
export interface JobInput {
  readonly name: JobInputName;
  readonly bytes: number;
  readonly sha256: Sha256;
}

export interface GuestReceipt extends ReceiptCommon {
  readonly kind: "guest";
  readonly commandNotFound?: true;
  readonly backend: NativeVmBackend | WasmBackend;
  readonly network?: GuestNetwork;
  /** Observed inside the guest. These values never repeat the job request. */
  readonly placement: {
    readonly onlineCpus: number;
    readonly cpuList: string;
    readonly memoryMiB: number;
  };
  readonly mounts?: readonly Mount[];
  /** The job's named inputs as its submitter staged them. The provider serves them on demand and does not hash them. */
  readonly inputs?: readonly JobInput[];
  /** Actual file payload bytes transferred through this job's Fabric exports. */
  readonly filesystem?: GuestFilesystemPayload;
  /** Present when the provider rule preferred native-vm and ran the job in Wasm instead. */
  readonly fallback?: { readonly from: "native-vm"; readonly why: string };
  /**
   * Present when a native VM guest ran in a root filesystem built from an archive or a registry image. `sha256` is
   * the archive's or the digest that named the image. A miss built the root image for this run and says how long that took.
   */
  readonly root?: { readonly image?: ContainerImageReceipt } & (
    | { readonly sha256: Sha256; readonly cache: "hit" }
    | { readonly sha256: Sha256; readonly cache: "miss"; readonly buildMs: number });
}

export interface ProcessReceipt extends ReceiptCommon {
  readonly kind: "process";
  readonly backend: ProcessBackend;
  readonly cwd: WorkspacePath;
  readonly network?: never;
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
      readonly state: "unreachable";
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
  | { readonly type: "output"; readonly stream: "stdout" | "stderr"; readonly data: Uint8Array }
  | { readonly type: "stopped" }
>;

/** The events a provider sends as JSON. Output travels as raw bytes beside them. */
export type JobStatusEvent = Exclude<JobEvent, { readonly type: "output" }>;

/**
 * The container image a root came from. `identity` is Docker's image ID, or the digest that named an image its provider
 * fetched. `platform` is the one its filesystem is for.
 */
export interface ContainerImageReceipt {
  readonly reference: string;
  readonly identity: `sha256:${string}`;
  readonly platform: `linux/${string}`;
}

export interface ProviderCapabilities {
  readonly schema: 1;
  readonly id: ProviderId;
  readonly name: string;
  /**
   * A digest of the machine's own identifier, the same for every provider the machine runs in any fabric, so a
   * machine enrolled twice counts once.
   */
  readonly host: Sha256;
  readonly platform: string;
  /** The instruction set of the provider's native guests, the host's own. */
  readonly architecture: GuestArchitecture;
  readonly release: {
    readonly name: ReleaseName;
    readonly publisher: PublisherId;
    readonly version: string;
    readonly artifactManifest: Sha256;
  };
  readonly backends: readonly Backend[];
  /** The operator explicitly permits guests to use this provider's network. */
  readonly directNetworking?: true;
  /** A detected native backend can still refuse jobs when it cannot allocate work disks. */
  readonly nativeAdmissionRefusal?: string;
  readonly nativeNetworkRefusal?: string;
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
  readonly publishedReleases?: readonly PublishedRelease[];
}

export interface PublishedRelease {
  readonly publisher: PublisherId;
  readonly artifactManifest: Sha256;
  readonly capabilities: ArtifactManifest["capabilities"];
}

export interface Offer {
  readonly provider: ProviderId;
  readonly freeCores: number;
  readonly freeSlots: number;
  /** The lower of the remaining guest budget and live host headroom. */
  readonly freeMemoryMiB: number;
  /** Remaining guest RAM budget, never below `freeMemoryMiB`. */
  readonly freeGuestBudgetMiB: number;
  /** Percentage of busy CPU time across the host between samples, when available. */
  readonly hostCpuPercent?: number;
  /** Memory the whole host can still hand out, other work and running guests included, when it can be read. It travels beside
   * the offer in `hostMemoryHeader`. */
  readonly hostAvailableMiB?: number;
  readonly at: number;
  readonly roots?: GuestRootOffer;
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
  /** Schema of each item when the verb streams. */
  readonly output: JsonSchema;
  readonly stream?: true;
}

export interface CapabilityDescriptor {
  readonly id: string;
  readonly contract: number;
  readonly verbs: readonly [CapabilityVerb, ...CapabilityVerb[]];
}

export interface ArtifactFile {
  readonly path: string;
  readonly sha256: Sha256;
  readonly bytes: number;
}

export interface ArtifactTask {
  readonly inputs?: Readonly<Record<string, "string" | "integer" | "boolean">>;
  readonly description?: string;
  readonly requires?: readonly string[];
  readonly cpus?: number;
  readonly memoryMiB?: number;
  readonly image?: string;
  readonly files?: "project";
  readonly execution?: "guest" | "workspace" | "span";
}

export type ArtifactCapability = {
  readonly expose: string;
  readonly contract: number;
} & CloseUnion<{ readonly task?: ArtifactTask } | { readonly descriptor?: CapabilityDescriptor }>;

export interface ArtifactManifest {
  readonly schema: 1;
  readonly publisher: PublisherId;
  readonly files: readonly ArtifactFile[];
  readonly capabilities: Dictionary<ArtifactCapability>;
  readonly kernels: readonly Sha256[];
}

export interface MountGrant {
  readonly export: ExportName;
  readonly snapshot?: ExportSnapshotId;
  readonly mode: "ro" | "rw";
  readonly job: JobId;
  readonly exporter: ProviderId;
  readonly url: string;
  readonly token: string;
  /** Unix time in milliseconds by which the job must bind the mount. */
  readonly expiresAt: number;
}

/** Only the guest package creates and consumes this opaque handle. */
export type GuestFilesystem = Brand<object, "GuestFilesystem">;

export type ProviderView = CloseUnion<
  | {
      readonly state: "ready";
      readonly capabilities: ProviderCapabilities;
      readonly offer: Offer;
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
