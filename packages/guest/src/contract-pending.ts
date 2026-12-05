import type { CreateKernelOptions, KernelSource, WorkerOption } from "unkernel";

export interface JobOptions {
  cpus?: number | undefined;
  onlineCpus?: number | undefined;
  memoryMiB?: number | undefined;
  kernel?: KernelSource | undefined;
  input?: string | Uint8Array | undefined;
  env?: Record<string, string> | string[] | undefined;
  cwd?: string | undefined;
  user?: string | number | undefined;
  signal?: AbortSignal | undefined;
  onEvent?: (event: JobEvent) => void;
}

export interface JobEvent {
  type: string;
  [field: string]: unknown;
}

export interface LocalPlacement {
  mode: "local";
  memoryMiB: number | undefined;
  transport?: { kind: "none"; reason: "one host" };
  hosts: { name: string; role: "local"; cpus: [number, number] }[];
  guest: {
    requestedCpus: number | "available";
    requestedOnlineCpus?: number;
    online?: string | undefined;
    onlineCpus?: number | undefined;
    present?: string | undefined;
    presentCpus?: number;
    reservedCpus?: number | undefined;
    kernelCpuLimit?: number | undefined;
    memoryMiB: number | undefined;
    linuxMemTotalMiB?: number | undefined;
    reservedMiB?: number;
    limitedBy?: string;
  };
}

interface Timing {
  bootMs: number | undefined;
  execMs: number;
  stopMs: number;
  totalMs: number;
}

export interface JobOutcome {
  command: string;
  args: readonly string[];
  exitCode: number | null;
  signal: number | null;
  stdout: string;
  stderr: string;
  placement: LocalPlacement;
  timing: Timing;
}

export interface NativeJobReceipt {
  kernel: string;
  architecture: string;
  userMs: number;
  systemMs: number;
  maxRssKiB: number | undefined;
}

export type Hypervisor = "vz" | "kvm";

export interface NativeJobOutcome {
  command: string | Uint8Array;
  args: readonly (string | Uint8Array)[];
  backend: "native-vm";
  hypervisor: Hypervisor;
  imageDigest: string;
  bootMs: number | undefined;
  runMs: number;
  exitCode: number | null;
  signal: string | null;
  signalNumber: number | undefined;
  stdout: Buffer;
  stderr: Buffer;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  placement: LocalPlacement;
  timing: Timing;
  receipt: NativeJobReceipt;
}

export interface GuestCapabilities {
  host: string;
  sharedArrayBuffer: boolean;
  hardwareModel?: string | undefined;
  cores?: number;
  memoryMiB?: number;
  sharedMemory64LimitMiB?: number;
}

export type NativeProbe =
  | { available: false; reason: string }
  | { available: true; hypervisor: Hypervisor; executable: string; imageDir: string; kernel: string; imageDigest: string };

export interface CpuOnlineResult {
  cpu: number;
  online: string;
  onlineCpus: number;
}

// The grant callback sees the RAM view created by the bundled inline SDK.
export interface GuestMemory {
  readonly banks: readonly WebAssembly.Memory[];
  readonly byteLength: number;
  readonly pages: number[];
  readonly imports: Readonly<Record<string, WebAssembly.Memory>>;
  segments(addr: number, length: number): Uint8Array[];
  read(addr: number, length: number): Uint8Array;
  data(addr: number, length: number): DataView;
  updateData<T>(addr: number, length: number, fn: (view: DataView) => T): T;
  write(addr: number, data: Uint8Array): void;
  update<T>(addr: number, length: number, fn: (bytes: Uint8Array) => T): T;
}

export type UserPageGrant = (linearPageBase: number, access: 0 | 1 | 2, memory: WebAssembly.Memory, ram: GuestMemory) => boolean | Promise<boolean>;

export type PlatformBootOptions = Omit<CreateKernelOptions, "kernel" | "cpus" | "memoryMiB" | "signal" | "restore"> &
  Omit<WorkerOption, "worker"> & {
    kernel?: KernelSource | undefined;
    cpus?: number | undefined;
    memoryMiB?: number | undefined;
    signal?: AbortSignal | undefined;
    worker?: boolean;
  } & (
    | { restore?: undefined; onlineCpus?: number | undefined }
    | { restore: NonNullable<CreateKernelOptions["restore"]>; onlineCpus?: never }
  );

export type BootOptions = Omit<PlatformBootOptions, "restore" | "onlineCpus" | "cpus" | "worker"> & {
  execution?: "wasm";
} & (
  | { restore?: undefined; onlineCpus?: number | undefined }
  | { restore: NonNullable<CreateKernelOptions["restore"]>; onlineCpus?: never }
) & (
  | { cpus?: number | undefined; worker?: boolean; userPageGrant?: never }
  | { cpus?: 1; worker?: false; userPageGrant: UserPageGrant }
);
