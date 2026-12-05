// The client-side wire shapes remain here until the shared contract lands.
export interface JobOptions {
  cpus?: number;
  memoryMiB?: number;
  input?: string | Uint8Array;
  env?: Record<string, string>;
  cwd?: string;
  user?: string | number;
  hosts?: 1 | "auto";
  signal?: AbortSignal | undefined;
  onEvent?: (event: JobEvent) => void;
  cancelAndWait?: boolean;
}

export interface Job {
  command: string;
  args?: readonly string[];
  options?: JobOptions;
}

export interface JobEvent {
  type: string;
  [field: string]: unknown;
}

export interface Placement {
  mode: string;
  memoryMiB?: number;
  hosts: { name: string; role: string; cpus?: readonly number[] }[];
  transport?: { kind: string; reason?: string };
  guest?: Record<string, unknown>;
  decision?: { hosts: 1; providers: { provider: string; host: string; cpus: number }[]; reason: string };
}

export interface JobOutcome {
  exitCode: number | null;
  command?: string;
  args?: string[];
  stdout?: string;
  stderr?: string;
  signal?: string | number | null;
  placement?: Placement;
  timing?: { bootMs?: number; execMs: number; stopMs?: number; totalMs: number };
}

export interface JobReceipt {
  url: string;
  id: string | undefined;
}

export interface ProviderCapabilities {
  limits: {
    maxMemoryMiB: number;
    maxCpus?: number;
    oneHostCpus?: number;
    concurrency: number;
  };
  active: number;
  freeCores?: number;
  backend?: string;
  workspaces?: string[];
  [field: string]: unknown;
}

export interface ProviderAdvert {
  api: 1;
  freeCores: number;
  maxGuestMemoryMiB: number;
  maxGuestCpus?: number;
  kernel?: { cpuLimit?: number; digest?: string | null };
  active?: number;
  host?: string;
  hardwareModel?: string;
  cores?: number;
  platform?: string;
}

export interface ProbeOptions {
  signal?: AbortSignal | undefined;
}

export interface WorkspaceProvider<Result = JobOutcome> {
  url: string;
  capabilities(options?: ProbeOptions): Promise<ProviderCapabilities>;
  run(command: string, args?: readonly string[], options?: JobOptions): Promise<Result>;
}
