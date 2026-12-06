import type { GuestReceipt } from "@fabric/contract";

// Provider-side job and event shapes until the shared Fabric contract lands.
export interface Job {
  command: string;
  args: string[];
  cpus: number | undefined;
  memoryMiB: number;
  input: string | { base64: string } | undefined;
  env: Record<string, string> | string[] | undefined;
  cwd: string | undefined;
  user: string | number | undefined;
  /** A guest job pinned to one backend. Without it the provider rule chooses. */
  backend?: "native-vm" | "wasm";
  mounts?: readonly {
    at: string;
    mode: "ro" | "rw";
    grant: {
      export: string;
      mode: "ro" | "rw";
      job: string;
      exporter: string;
      url: string;
      token: string;
      expiresAt: number;
    };
  }[];
}

export interface PlacementDecision {
  hosts: 1;
  providers: { provider: string; host: string; cpus: number }[];
  reason: string;
}

export interface JobOutcome {
  exitCode: number | null;
  command?: string;
  args?: readonly string[];
  stdout?: string;
  stderr?: string;
  signal?: string | number | null;
  /** The guest backend that ran the job, and why the provider rule fell back from native-vm. */
  backend?: GuestReceipt["backend"];
  fallback?: GuestReceipt["fallback"];
  placement?: { decision?: PlacementDecision; mode: string; guest?: {
    onlineCpus?: number | undefined;
    online?: string | undefined;
    linuxMemTotalMiB?: number | undefined;
  } };
  timing?: { bootMs: number | undefined; execMs: number; stopMs: number };
}

export interface JobEvent {
  type: string;
  [field: string]: unknown;
}

export interface JobContext {
  id: string;
  signal: AbortSignal;
  onEvent(event: JobEvent): void | Promise<void>;
}

export interface JobError {
  name: string;
  message: string;
  code?: unknown;
  capability?: unknown;
  reason?: unknown;
}

export interface ProviderLimits {
  maxCpus: number;
  maxMemoryMiB: number;
  concurrency: number;
  maxSeconds: number;
  oneHostCpus?: number;
  hostCores?: number;
  kernelCpuLimit?: number;
  hostName?: string;
  heartbeatMs?: number;
}

export interface ProviderCapabilities {
  backend?: string;
  host?: string;
  platform?: string;
  workspaces?: string[];
  provider?: { name: string; remote: string | URL };
  capabilities?: {
    host: string;
    hardwareModel?: string | undefined;
    cores: number;
    memoryMiB: number;
    sharedArrayBuffer: boolean;
    sharedMemory64LimitMiB: number;
  };
  [field: string]: unknown;
}
