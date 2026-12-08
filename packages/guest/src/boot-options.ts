import type { CreateKernelOptions, KernelSource, WorkerOption } from "unkernel";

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

export type BootOptions = Omit<PlatformBootOptions, "restore" | "onlineCpus"> & {
  execution?: "wasm";
} & (
  | { restore?: undefined; onlineCpus?: number | undefined }
  | { restore: NonNullable<CreateKernelOptions["restore"]>; onlineCpus?: never }
);
