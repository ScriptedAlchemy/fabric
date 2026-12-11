import { decodeJsonText, recordAt } from "./validation.ts";

export interface SpanHello {
  t: "hello";
  member: string;
  cpus: number;
  kernel: string;
  arch: string;
}

/**
 * A process to start. The root command carries `supervise` and no `root`. Every other spawn names in `root` the id of
 * the root command it descends from, so the hub credits it to that command and ends it with that command.
 */
export interface SpanSpawn {
  t: "spawn";
  id: string;
  root?: string;
  path: string;
  argv: string[];
  env: string[];
  cwd: string;
  stdin: "stream" | "null-device" | "eof-pipe";
  supervise?: true;
  uid?: number;
  gid?: number;
  groups?: number[];
  umask?: number;
  rlimits?: SpanRlimit[];
}

interface SpanRlimit {
  resource: number;
  soft: number | null;
  hard: number | null;
}

export const spanWindowBytes = 1024 * 1024;
export const spanFrameBytes = 4 * 1024 * 1024;
/** Includes containers and values, but not object keys. Shared with native/span/frame.go. */
export const spanFrameNodes = 10_000;
export const spanDataBytes = 64 * 1024;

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
  | { t: "credit"; id: string; fd: 0 | 1 | 2; bytes: number }
  | { t: "closed"; id: string; fd: 1 | 2 }
  | { t: "signal"; id: string; signal: number }
  | ({ t: "exit"; id: string } & SpanStatus)
  | ({ t: "stats"; id: string } & SpanUsage);

const text = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");
const nonempty = (value: unknown): value is string => text(value) && value.length > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const measurement = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export function spanDataSize(data: string): number {
  return data.length * 3 / 4 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

const base64 = (value: unknown): value is string => typeof value === "string" && value.length <= Math.ceil(spanDataBytes / 3) * 4 &&
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) && spanDataSize(value) <= spanDataBytes;
const linuxId = (value: unknown): value is number => integer(value, 0, 0xffffffff);
const groupsArray = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 64 && value.every(linuxId);
const limit = (value: unknown): value is number | null => value === null || integer(value, 0);

function rlimit(value: unknown): value is SpanRlimit {
  const parsed = recordAt(value, "$");
  if (!parsed.ok) return false;
  const { resource, soft, hard } = parsed.value;
  return Object.keys(parsed.value).length === 3 && integer(resource, 0, 15) && limit(soft) && limit(hard);
}

const limitsArray = (value: unknown): value is SpanRlimit[] => Array.isArray(value) && value.length <= 16 && value.every(rlimit) &&
  new Set(value.map(({ resource }) => resource)).size === value.length;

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
      const { root, path, argv, env, cwd, stdin, supervise, uid, gid, groups, umask, rlimits } = record;
      if (stdin !== "null-device" && stdin !== "stream" && stdin !== "eof-pipe") return;
      if (only("id", "root", "path", "argv", "env", "cwd", "stdin", "supervise", "uid", "gid", "groups", "umask", "rlimits") && nonempty(path) &&
          (supervise === true ? root === undefined : nonempty(root)) &&
          (stdin === "null-device" || (stdin === "stream" ? supervise === true : supervise === undefined)) &&
          strings(argv) && nonempty(argv[0]) && strings(env) && text(cwd) && (cwd.startsWith("/") || (supervise === true && cwd === "")) &&
          (supervise === undefined || supervise === true) && (uid === undefined || linuxId(uid)) &&
          (gid === undefined || linuxId(gid)) && (groups === undefined || groupsArray(groups)) &&
          (umask === undefined || integer(umask, 0, 0o777)) && (rlimits === undefined || limitsArray(rlimits))) {
        return { t, id, ...(nonempty(root) && { root }), path, argv, env, cwd, stdin, ...(supervise && { supervise }), ...(uid !== undefined && { uid }),
          ...(gid !== undefined && { gid }), ...(groups !== undefined && { groups }), ...(umask !== undefined && { umask }),
          ...(rlimits !== undefined && { rlimits }) };
      }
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
    case "credit": {
      const { fd, bytes } = record;
      if (only("id", "fd", "bytes") && (fd === 0 || fd === 1 || fd === 2) && integer(bytes, 1, 0x7fffffff)) return { t, id, fd, bytes };
      return;
    }
    case "closed": {
      const { fd } = record;
      if (only("id", "fd") && (fd === 1 || fd === 2)) return { t, id, fd };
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
  if (line.byteLength >= spanFrameBytes) throw new TypeError("Span frame exceeds 4194304 bytes including newline");
  const decoded = decodeJsonText(new TextDecoder("utf-8", { fatal: true }).decode(line), {
    maxBytes: spanFrameBytes, maxNodes: spanFrameNodes,
  });
  if (!decoded.ok) throw new TypeError(decoded.error.message);
  const parsed = frame(decoded.value);
  if (!parsed) throw new TypeError("Invalid span frame");
  return parsed;
}

export function spanExitCode(exit: SpanStatus): number {
  return "status" in exit ? exit.status : "signal" in exit ? 128 + exit.signal : 1;
}
