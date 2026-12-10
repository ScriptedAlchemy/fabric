import { decodeJsonText, recordAt } from "./validation.ts";

export interface SpanHello {
  t: "hello";
  member: string;
  cpus: number;
  kernel: string;
  arch: string;
}

export interface SpanSpawn {
  t: "spawn";
  id: string;
  path: string;
  argv: string[];
  env: string[];
  cwd: string;
  supervise?: true;
}

export type SpanStatus = { status: number } | { signal: number } | { error: string };

export interface SpanUsage {
  userMs: number;
  systemMs: number;
  maxRssKiB: number;
}

export type SpanFrame = SpanHello | SpanSpawn
  | { t: "capacity"; remote: number }
  | { t: "in"; id: string; data: string }
  | { t: "in-end"; id: string }
  | { t: "out"; id: string; fd: 1 | 2; data: string }
  | { t: "signal"; id: string; signal: number }
  | ({ t: "exit"; id: string } & SpanStatus)
  | ({ t: "stats"; id: string } & SpanUsage);

const text = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");
const nonempty = (value: unknown): value is string => text(value) && value.length > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const measurement = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const base64 = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value);

function frame(value: unknown): SpanFrame | undefined {
  const parsed = recordAt(value, "$");
  if (!parsed.ok) return;
  const { value: record } = parsed;
  const { t } = record;
  const keys = Object.keys(record);
  const only = (...expected: string[]) => keys.every(key => key === "t" || expected.includes(key));
  if (t === "hello") {
    const member = record.member, cpus = record.cpus, kernel = record.kernel, arch = record.arch;
    if (only("member", "cpus", "kernel", "arch") && nonempty(member) && integer(cpus, 1) && nonempty(kernel) && nonempty(arch)) {
      return { t, member, cpus, kernel, arch };
    }
    return;
  }
  if (t === "capacity") {
    const remote = record.remote;
    if (only("remote") && integer(remote, 0)) return { t, remote };
    return;
  }
  const id = record.id;
  if (!nonempty(id)) return;
  switch (t) {
    case "spawn": {
      const path = record.path, argv = record.argv, env = record.env, cwd = record.cwd, supervise = record.supervise;
      if (only("id", "path", "argv", "env", "cwd", "supervise") && nonempty(path) &&
          strings(argv) && nonempty(argv[0]) && strings(env) && text(cwd) && cwd.startsWith("/") &&
          (supervise === undefined || supervise === true)) return { t, id, path, argv, env, cwd, ...(supervise && { supervise }) };
      return;
    }
    case "in": {
      const data = record.data;
      if (only("id", "data") && base64(data)) return { t, id, data };
      return;
    }
    case "in-end": return only("id") ? { t, id } : undefined;
    case "out": {
      const fd = record.fd, data = record.data;
      if (only("id", "fd", "data") && (fd === 1 || fd === 2) && base64(data)) return { t, id, fd, data };
      return;
    }
    case "signal": {
      const signal = record.signal;
      if (only("id", "signal") && integer(signal, 1, 64)) return { t, id, signal };
      return;
    }
    case "exit": {
      const status = record.status, signal = record.signal, error = record.error;
      if (only("id", "status") && integer(status, 0, 255)) return { t, id, status };
      if (only("id", "signal") && integer(signal, 1, 64)) return { t, id, signal };
      if (only("id", "error") && nonempty(error)) return { t, id, error };
      return;
    }
    case "stats": {
      const userMs = record.userMs, systemMs = record.systemMs, maxRssKiB = record.maxRssKiB;
      if (only("id", "userMs", "systemMs", "maxRssKiB") && measurement(userMs) && measurement(systemMs) && measurement(maxRssKiB)) {
        return { t, id, userMs, systemMs, maxRssKiB };
      }
    }
  }
}

export function parseSpanFrame(line: Uint8Array): SpanFrame {
  const decoded = decodeJsonText(new TextDecoder("utf-8", { fatal: true }).decode(line));
  if (!decoded.ok) throw new TypeError(decoded.error.message);
  const parsed = frame(decoded.value);
  if (!parsed) throw new TypeError("Invalid span frame");
  return parsed;
}

export function spanExitCode(exit: SpanStatus): number {
  return "status" in exit ? exit.status : "signal" in exit ? 128 + exit.signal : 1;
}
