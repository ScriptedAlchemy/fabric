import { isIPv4 } from "node:net";
import { isSha256, isText, networkFor } from "./derive.ts";
import type { Network, NonEmpty, Provider } from "./types.ts";

export const defaultSpeedMiB = 128;
export const maximumSpeedMiB = 2048;
export const minimumMemoryMiB = 20 * 1024;
export const minimumFreeMiB = 50 * 1024;
export const bytesPerMiB = 1024 * 1024;

export interface SpeedHost {
  readonly id: string;
  readonly kernel: string;
  readonly pageSize: number;
  readonly swapUsedMiB: number;
  readonly availableMiB: number;
  readonly freeMiB: number;
}

export interface SpeedLink {
  readonly from: string;
  readonly to: string;
  readonly source: string;
  readonly destination: string;
  readonly kind: "lan" | "direct" | "local-socket";
}

interface SpeedRowLabel {
  readonly id: string;
  readonly resource: string;
  readonly path: string;
  readonly host?: string;
  readonly link?: SpeedLink;
  readonly doesNotShow: string;
}

export type SpeedCheck = {
  readonly tool: string;
} & ({
  readonly value: number;
  readonly differencePercent: number;
  readonly reason?: string;
} | {
  readonly value?: never;
  readonly differencePercent?: never;
  readonly reason: string;
});

export type SpeedRow = SpeedRowLabel & ({
  readonly status: "measured";
  readonly value: number;
  readonly unit: "MiB/s" | "ms" | "pages/s";
  readonly bytes: number;
  readonly independent?: SpeedCheck;
  readonly ceiling?: { readonly id: string; readonly percent: number };
} | {
  readonly status: "skipped" | "failed";
  readonly reason: string;
});

export interface SpeedRecord {
  readonly schema: 2;
  readonly mode: "speed";
  readonly startedAt: string;
  readonly scope: string;
  readonly method: NonEmpty<string>;
  readonly doesNotShow: NonEmpty<string>;
  readonly network: Network;
  readonly providers: NonEmpty<Provider>;
  readonly kernels: readonly string[];
  readonly sizeMiB: number;
  readonly hosts: readonly SpeedHost[];
  readonly measurements: readonly SpeedRow[];
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const integer = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

export function isSpeedHost(value: unknown): value is SpeedHost {
  return object(value) && isSha256(value.id) && isText(value.kernel) &&
    integer(value.pageSize, 1) && integer(value.availableMiB, 0) && integer(value.freeMiB, 0) &&
    typeof value.swapUsedMiB === "number" && Number.isFinite(value.swapUsedMiB) && value.swapUsedMiB >= 0;
}

function isSpeedLink(value: unknown): value is SpeedLink {
  return object(value) && isSha256(value.from) && isSha256(value.to) && typeof value.source === "string" && isIPv4(value.source) &&
    typeof value.destination === "string" && isIPv4(value.destination) &&
    (value.kind === "local-socket" ? value.from === value.to : value.from !== value.to && (value.kind === "lan" || value.kind === "direct"));
}

export function isSpeedRow(value: unknown): value is SpeedRow {
  if (!object(value) || ![value.id, value.resource, value.path, value.doesNotShow].every(isText)) return false;
  if (value.link !== undefined ? value.host !== undefined || !isSpeedLink(value.link) : value.host !== undefined && !isSha256(value.host)) return false;
  if (value.status === "skipped" || value.status === "failed") {
    return isText(value.reason) && value.value === undefined && value.bytes === undefined && value.unit === undefined && value.ceiling === undefined && value.independent === undefined;
  }
  return value.status === "measured" && value.reason === undefined &&
    (value.host !== undefined || value.link !== undefined) && integer(value.bytes, 1) &&
    positive(value.value) && (value.independent === undefined || validCheck(value.independent, value.value)) &&
    (value.unit === "MiB/s" || value.unit === "ms" || value.unit === "pages/s") &&
    (value.ceiling === undefined || (object(value.ceiling) && isText(value.ceiling.id) &&
      typeof value.ceiling.percent === "number" && Number.isFinite(value.ceiling.percent) && value.ceiling.percent > 0));
}

function validCheck(value: unknown, measured: number) {
  if (!object(value) || !isText(value.tool)) return false;
  if (value.value === undefined) return value.differencePercent === undefined && isText(value.reason);
  if (!positive(value.value) || typeof value.differencePercent !== "number" || !Number.isFinite(value.differencePercent)) return false;
  const difference = 100 * (measured / value.value - 1);
  return Math.abs(difference - value.differencePercent) <= 0.000001 &&
    (Math.abs(difference) <= 15 ? value.reason === undefined || isText(value.reason) : isText(value.reason));
}

export function checkSpeedMeasurements(record: Record<string, unknown>, providers: NonEmpty<Provider> | undefined, problems: string[]) {
  if (!integer(record.sizeMiB, 1) || record.sizeMiB > maximumSpeedMiB) problems.push("speed size is outside the supported range");
  if (providers && record.network !== networkFor(providers)) problems.push("network does not match the provider identities");
  if (!Array.isArray(record.hosts) || !record.hosts.every(isSpeedHost)) {
    problems.push("speed hosts need physical identity, page size, kernel, memory, disk and swap");
    return;
  }
  const hosts = new Set(record.hosts.map(host => host.id));
  if (hosts.size !== record.hosts.length || record.hosts.some(host => !providers?.some(p => p.identity.id === host.id))) {
    problems.push("speed hosts must match unique physical providers");
  }
  if (!Array.isArray(record.measurements) || !record.measurements.length || !record.measurements.every(isSpeedRow)) {
    problems.push("speed measurements need labels, limitations and a positive value or a reason");
    return;
  }
  const rows = new Map<string, SpeedRow>(record.measurements.map(row => [row.id, row]));
  if (rows.size !== record.measurements.length) problems.push("speed measurement IDs must be unique");
  for (const row of rows.values()) {
    if ((row.host && !hosts.has(row.host)) || (row.link && (!hosts.has(row.link.from) || !hosts.has(row.link.to)))) {
      problems.push(`speed measurement ${row.id} names an unknown physical host`);
    }
    if (row.status !== "measured" || !row.ceiling) continue;
    const ceiling = rows.get(row.ceiling.id);
    const reverse = row.resource === "bulk write" && row.link && ceiling?.link &&
      row.link.from === ceiling.link.to && row.link.to === ceiling.link.from &&
      row.link.source === ceiling.link.destination && row.link.destination === ceiling.link.source && row.link.kind === ceiling.link.kind;
    if (!ceiling || ceiling === row || ceiling.status !== "measured" || ceiling.unit !== row.unit ||
        ceiling.host !== row.host || (!reverse && JSON.stringify(ceiling.link) !== JSON.stringify(row.link)) ||
        Math.abs(100 * row.value / ceiling.value - row.ceiling.percent) > 0.000001) {
      problems.push(`speed measurement ${row.id} has an incompatible or incorrect ceiling`);
    }
  }
}

export function formatSpeedReport(record: SpeedRecord) {
  const names = new Map(record.providers.map(provider => [provider.identity.id, provider.name]));
  const name = (id: string) => `${names.get(id) ?? "Host"} (${id.slice(0, 8)})`;
  return [
    `speed benchmark · ${record.network} · ${record.sizeMiB} MiB payload`,
    ...record.hosts.map(host => `${name(host.id)} · ${host.kernel}, ${host.pageSize} B pages, ${host.swapUsedMiB.toFixed(1)} MiB swap in use`),
    ...record.measurements.map(row => {
      const where = row.link ? `${name(row.link.from)} ${row.link.source} → ${name(row.link.to)} ${row.link.destination} (${row.link.kind})`
        : row.host ? name(row.host) : "fleet";
      const result = row.status === "measured" ? `${row.value.toFixed(2)} ${row.unit}${row.ceiling ? ` (${row.ceiling.percent.toFixed(1)}% of ceiling)` : ""}`
        : `${row.status} — ${row.reason}`;
      const checked = row.status === "measured" && row.independent;
      const check = row.status === "measured" && checked ? `\n    ${checked.tool}${checked.value === undefined ? "" :
        ` ${checked.value.toFixed(2)} ${row.unit} (${checked.differencePercent.toFixed(1)}% difference)`}${checked.reason ? ` · ${checked.reason}` : ""}` : "";
      return `  ${where} · ${row.resource} · ${row.path} · ${result}\n    Does not show ${row.doesNotShow}${check}`;
    }),
  ].join("\n");
}
