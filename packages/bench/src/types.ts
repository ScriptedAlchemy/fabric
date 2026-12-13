export const benchmarkModes = ["local", "fleet", "workspace", "mount", "browser", "portable", "checkpoint-motion"] as const;
export type BenchmarkMode = (typeof benchmarkModes)[number];

export function isBenchmarkMode(value: string): value is BenchmarkMode {
  return (benchmarkModes as readonly string[]).includes(value);
}
export type NonEmpty<T> = readonly [T, ...T[]];

export interface MachineIdentity {
  readonly platform: string;
  readonly architecture: string;
  readonly hardwareModel: string;
  readonly cores: number;
  readonly id: string;
}

export interface HostLoad {
  readonly loadAverage: readonly [number, number, number];
  readonly busiest?: readonly string[];
}

export interface Provider {
  readonly name: string;
  readonly identity: MachineIdentity;
  readonly backends: readonly string[];
  readonly load: HostLoad;
}

export interface Job {
  readonly provider: string;
  readonly backend: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cpus?: number;
  readonly memoryMiB?: number;
}

export interface Toolchain {
  readonly node: string;
  readonly tsc: string;
}

export interface JobResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly backend: string;
  readonly imageSha256?: string;
  readonly toolchain?: Toolchain;
}

export interface FleetJob extends Omit<Job, "provider"> {
  readonly provider?: string;
  readonly expectedSha256: string;
}

export type FleetJobResult = JobTiming & { readonly provider: string | null } & (
  | { readonly result: JobResult; readonly error?: never }
  | { readonly error: string; readonly result?: never }
);

export type JobEvent = "boot" | "booted" | "exec" | "stop";

export interface Fabric {
  /** The participating providers, with identity and load sampled on each host. */
  listProviders(): Promise<NonEmpty<Provider>>;
  runJob(job: Job, observe: (event: JobEvent) => void): Promise<JobResult>;
  runFleet?(jobs: NonEmpty<FleetJob>): Promise<readonly FleetJobResult[]>;
}

export type Phase = { readonly work: string } & (
  | { readonly job: Job | NonEmpty<Job>; readonly fleet?: never }
  | { readonly fleet: NonEmpty<FleetJob>; readonly job?: never }
);

export type Measure = (phase: Phase) => Promise<{ readonly ms: number; readonly sha256: string }>;

export interface Benchmark<Arm extends string, Prepared> {
  readonly mode: BenchmarkMode;
  readonly scope: string;
  readonly method: NonEmpty<string>;
  readonly arms: NonEmpty<Arm>;
  readonly doesNotShow: NonEmpty<string>;
  prepare(adapter: Fabric, providers: NonEmpty<Provider>): Promise<Prepared>;
  unavailable?(arm: Arm, prepared: Prepared): string | undefined;
  run(arm: Arm, prepared: Prepared, measure: Measure): Promise<void>;
}

interface JobTiming {
  readonly ms: number;
  readonly bootMs?: number;
  readonly execMs?: number;
  /** Milliseconds since fleet scheduling began, measured at the client. */
  readonly guestEvents?: { readonly bootedMs: number; readonly stoppedMs: number };
}

export interface JobRun extends JobTiming {
  readonly provider: string | null;
  readonly backend: string;
  readonly receipt?: {
    readonly backend: string;
    readonly imageSha256?: string;
    readonly toolchain?: Toolchain;
    readonly exitCode: number | null;
  };
  readonly sha256?: string;
  readonly error?: string;
}

export interface PhaseRun {
  readonly work: string;
  readonly ms: number;
  readonly jobs: readonly JobRun[];
  readonly sha256?: string;
  readonly error?: string;
}

interface RunPosition {
  readonly round: number;
  readonly arm: string;
}

export type Run = RunPosition & (
  | { readonly status: "passed"; readonly phases: readonly PhaseRun[] }
  | { readonly status: "failed"; readonly phases: readonly PhaseRun[]; readonly reason: string }
  | { readonly status: "skipped"; readonly reason: string }
);

export interface TimingSummary {
  readonly values: readonly number[];
  readonly count: number;
  readonly medianMs?: number;
}

export interface PhaseSummary {
  readonly arm: string;
  readonly work: string;
  readonly ms: TimingSummary;
  readonly bootMs?: TimingSummary;
  readonly execMs?: TimingSummary;
}

export type Network = "none" | "hardware" | "local-socket";

export type FleetBackend = "wasm" | "native-vm";

interface FleetArmComparison {
  readonly medianMs: number;
  readonly hostCount: number;
  /** Successful jobs per host, summed across all matched rounds. */
  readonly jobsByHost: readonly { readonly hostId: string; readonly jobs: number }[];
}

export type FleetComparison =
  | { readonly status: "unavailable"; readonly reason: string }
  | {
      readonly status: "available";
      readonly rounds: number;
      readonly backend: FleetBackend;
      readonly imageSha256: string;
      readonly sha256: string;
      readonly one: FleetArmComparison;
      readonly all: FleetArmComparison;
      readonly speedup: number;
    };

export interface BenchmarkRecord {
  readonly schema: 2;
  readonly mode: BenchmarkMode;
  readonly startedAt: string;
  readonly scope: string;
  readonly method: readonly string[];
  readonly doesNotShow: NonEmpty<string>;
  readonly network: Network;
  readonly providers: NonEmpty<Provider>;
  readonly kernels: readonly string[];
  readonly rounds: number;
  readonly arms: NonEmpty<string>;
  readonly runs: readonly Run[];
  readonly summary: readonly PhaseSummary[];
  readonly fleetComparison?: FleetComparison;
}
