import type { CreateKernelOptions, KernelSource, WorkerOption } from "unkernel";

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
