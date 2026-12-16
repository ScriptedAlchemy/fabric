import type { CreateKernelOptions, KernelSource, WorkerOption } from "unkernel";
import type { GuestNetwork } from "@fabric/contract";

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

export type BootOptions = Omit<PlatformBootOptions, "restore" | "onlineCpus"> & (
  | { restore?: undefined; onlineCpus?: number | undefined }
  | { restore: NonNullable<CreateKernelOptions["restore"]>; onlineCpus?: never }
);

export function guestNetworkOptions(network: GuestNetwork | undefined): Pick<BootOptions, "net"> {
  if (network !== undefined && network !== "isolated" && network !== "direct") {
    throw new TypeError('network must be "isolated" or "direct"');
  }
  return network === "direct" ? { net: { kind: "net", backend: { kind: "direct" }, hostLoopback: false } } : {};
}
