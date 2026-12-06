// The pre-contract provider wire: `/capabilities`, `/advert` and the `/jobs`
// event stream that `connect().run()` reads.
export interface LegacyEvent {
  type: string;
  [field: string]: unknown;
}

export interface LegacyPlacement {
  mode: string;
  memoryMiB?: number;
  hosts: { name: string; role: string; cpus?: readonly number[] }[];
  transport?: { kind: string; reason?: string };
  guest?: Record<string, unknown>;
  decision?: { hosts: 1; providers: { provider: string; host: string; cpus: number }[]; reason: string };
}

export interface LegacyOutcome {
  exitCode: number | null;
  command?: string;
  args?: string[];
  stdout?: string;
  stderr?: string;
  signal?: string | number | null;
  placement?: LegacyPlacement;
  timing?: { bootMs?: number; execMs: number; stopMs?: number; totalMs: number };
}

export interface LegacyCapabilities {
  limits: {
    maxMemoryMiB: number;
    memoryBudgetMiB?: number;
    memoryLimitMiB?: number;
    memoryHeadroomMiB?: number;
    maxCpus?: number;
    oneHostCpus?: number;
    concurrency: number;
  };
  active: number;
  freeCores?: number;
  freeMemoryMiB?: number;
  reservedMemoryMiB?: number;
  memoryBudgetMiB?: number;
  backend?: string;
  workspaces?: string[];
  [field: string]: unknown;
}

export interface ProviderAdvert {
  api: 1;
  freeCores: number;
  freeMemoryMiB?: number;
  reservedMemoryMiB?: number;
  memoryBudgetMiB?: number;
  maxGuestMemoryMiB: number;
  maxGuestCpus?: number;
  kernel?: { cpuLimit?: number; digest?: string | null };
  active?: number;
  host?: string;
  hardwareModel?: string;
  cores?: number;
  platform?: string;
}

export async function* readLegacyEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buffered.trim()) yield JSON.parse(buffered);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function field(value: unknown, key: PropertyKey): unknown {
  // Error and protocol objects can have symbolic or inherited fields.
  return value != null ? Reflect.get(Object(value), key) : undefined;
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function optionalNumber(value: unknown): boolean {
  return value === undefined || typeof value === "number";
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalMemory(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

export function isCapabilities(value: unknown): value is LegacyCapabilities {
  if (!isRecord(value) || !isRecord(value.limits)) return false;
  const { limits, active, freeCores, freeMemoryMiB, reservedMemoryMiB, memoryBudgetMiB, backend, workspaces } = value;
  return typeof active === "number" && typeof limits.concurrency === "number" &&
    typeof limits.maxMemoryMiB === "number" && optionalNumber(limits.maxCpus) &&
    optionalNumber(limits.oneHostCpus) && optionalNumber(freeCores) && optionalString(backend) &&
    optionalMemory(freeMemoryMiB) && optionalMemory(reservedMemoryMiB) && optionalMemory(memoryBudgetMiB) &&
    optionalMemory(limits.memoryBudgetMiB) && optionalMemory(limits.memoryLimitMiB) && optionalMemory(limits.memoryHeadroomMiB) &&
    (workspaces === undefined || isStringArray(workspaces));
}

export function isAdvert(value: unknown): value is ProviderAdvert {
  if (!isRecord(value)) return false;
  const { api, freeCores, freeMemoryMiB, reservedMemoryMiB, memoryBudgetMiB, maxGuestMemoryMiB, maxGuestCpus, kernel, active, host, hardwareModel, cores, platform } = value;
  return api === 1 && typeof freeCores === "number" && typeof maxGuestMemoryMiB === "number" &&
    optionalNumber(maxGuestCpus) && optionalNumber(active) && optionalString(host) &&
    optionalMemory(freeMemoryMiB) && optionalMemory(reservedMemoryMiB) && optionalMemory(memoryBudgetMiB) &&
    optionalString(hardwareModel) && optionalNumber(cores) && optionalString(platform) &&
    (kernel === undefined || isRecord(kernel) && optionalNumber(kernel.cpuLimit) &&
      (kernel.digest === null || optionalString(kernel.digest)));
}

function isPlacement(value: unknown): value is LegacyPlacement {
  if (!isRecord(value)) return false;
  const { mode, memoryMiB, hosts, transport, guest, decision } = value;
  return typeof mode === "string" && optionalNumber(memoryMiB) && Array.isArray(hosts) &&
    hosts.every((host: unknown) => isRecord(host) && typeof host.name === "string" && typeof host.role === "string" &&
      (host.cpus === undefined || Array.isArray(host.cpus) && host.cpus.every((cpu: unknown) => typeof cpu === "number"))) &&
    (transport === undefined || isRecord(transport) && typeof transport.kind === "string" && optionalString(transport.reason)) &&
    (guest === undefined || isRecord(guest)) &&
    (decision === undefined || isRecord(decision) && decision.hosts === 1 && typeof decision.reason === "string" &&
      Array.isArray(decision.providers) && decision.providers.every((provider: unknown) =>
        isRecord(provider) && typeof provider.provider === "string" && typeof provider.host === "string" && typeof provider.cpus === "number"));
}

export function isOutcome(value: unknown): value is LegacyOutcome {
  if (!isRecord(value)) return false;
  const { exitCode, command, args, stdout, stderr, signal, placement, timing } = value;
  return (exitCode === null || typeof exitCode === "number") && optionalString(command) && optionalString(stdout) && optionalString(stderr) &&
    (args === undefined || isStringArray(args)) && (signal === null || optionalString(signal) || typeof signal === "number") &&
    (placement === undefined || isPlacement(placement)) &&
    (timing === undefined || isRecord(timing) && typeof timing.execMs === "number" && typeof timing.totalMs === "number" &&
      optionalNumber(timing.bootMs) && optionalNumber(timing.stopMs));
}

export function isEvent(value: unknown): value is LegacyEvent {
  return isRecord(value) && typeof value.type === "string";
}

