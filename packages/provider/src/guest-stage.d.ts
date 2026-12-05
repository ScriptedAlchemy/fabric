// The guest conversion replaces these declarations with its project reference.
declare module "@fabric/guest/assets" {
  export function readAsset(name: string, base?: string | URL): Promise<Uint8Array<ArrayBuffer>>;
}
declare module "@fabric/guest/capabilities" {
  export function sharedMemory64LimitMiB(ceilingMiB?: number): number;
}
declare module "@fabric/guest/hardware-model" {
  export function hardwareModel(): Promise<string | undefined>;
}
declare module "@fabric/guest/kernel-info" {
  export function kernelCpuLimit(kernel: Uint8Array): number | undefined;
}
declare module "@fabric/guest/job-options" {
  export function checkHostCount(hosts: unknown): void;
}
declare module "@fabric/guest/native" {
  export function hostKey(): string;
}
declare module "@fabric/guest/machine" {
  export function run(command: string, args: readonly string[], options: {
    cpus: number | undefined;
    memoryMiB: number;
    input: string | Uint8Array | undefined;
    env: Record<string, string> | string[] | undefined;
    cwd: string | undefined;
    user: string | number | undefined;
    signal: AbortSignal;
    onEvent: (event: import("./contract-pending.ts").JobEvent) => void;
  }): Promise<import("./contract-pending.ts").JobOutcome>;
}
