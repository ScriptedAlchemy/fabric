import { jobIdAt, providerIdAt } from "./identifiers.ts";
import type { JobId, ParseResult, ProviderId } from "./types.ts";
import { decodeJsonText, fail, ok, onlyFields, recordAt } from "./validation.ts";

export interface SpanHello {
  t: "hello";
  member: string;
  cpus: number;
  kernel: string;
  arch: string;
}

/**
 * A process to start. The root command carries `supervise` and no `root`. Every other spawn names in `root` the id of
 * the root command it descends from, so the hub credits it to that command and ends it with that command. `target` is the
 * name of the one member its origin pinned it to with FABRIC_SPAN_TARGET: the hub places it there or nowhere.
 */
export interface SpanSpawn {
  t: "spawn";
  id: string;
  root?: string;
  target?: string;
  path: string;
  argv: string[];
  env: string[];
  cwd: string;
  stdin: "stream" | "null-device" | "eof-pipe";
  /** Bits 0 to 2 identify relayed anonymous stream socket stdio. */
  sockets?: number;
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
export const spanControlBytes = 4 * 1024 * 1024;
/** Includes containers and values, but not object keys. Shared with native/span/frame.go. */
export const spanFrameNodes = 10_000;
export const spanDataBytes = 64 * 1024;
// Binary frames start with NUL, then the descriptor, a little-endian payload length, and a 16-byte process ID.
export const spanDataHeaderBytes = 22;
export const spanPeerControl = { open: 0, frames: 1, end: 2 } as const;
const dataPrefixBytes = 6;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const processId = (value: unknown): value is string =>
  typeof value === "string" && value.length === 36 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

export type SpanStatus = { status: number } | { signal: number } | { error: string; neverStarted?: true };

export interface SpanJobMember {
  readonly provider: ProviderId;
  readonly job: JobId;
}

/** The frame format members relay to each other. Raise it with any change to those frames, so a provider with another format refuses its member before boot. */
export const spanWire = 2;
/** Where a refusal for another format points. A provider from before the number existed names the same unknown field. */
export const spanWirePath = "$.span.wire";

/** The first job is the origin. `wire` is present exactly when there is another member to relay to. */
export interface SpanJob {
  readonly jobs: readonly SpanJobMember[];
  readonly agentBytes: number;
  readonly wire?: typeof spanWire;
}

export interface SpanPeerOpen {
  readonly origin: JobId;
  readonly target: JobId;
  readonly owner: ProviderId;
}

export function parseSpanJob(value: unknown): ParseResult<SpanJob> {
  const path = "$.span";
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const { agentBytes, jobs, wire } = record.value;
  const relays = Array.isArray(jobs) && jobs.length > 1;
  // Compare this first, because another format can also change the fields below.
  if (wire !== (relays ? spanWire : undefined)) {
    return fail(spanWirePath, "invalid-value", `This provider relays Span streams in format ${spanWire}. Run the same Fabric version on every member and the submitter.`);
  }
  const extra = onlyFields(record.value, ["agentBytes", "jobs", "wire"], path);
  if (extra) return extra;
  if (!integer(agentBytes, 1, 32 * spanWindowBytes)) return fail(path, "invalid-value", "Invalid Span agent size.");
  if (!Array.isArray(jobs) || jobs.length < 1 || jobs.length > 64) {
    return fail(path, "invalid-value", "Expected one to 64 Span members.");
  }
  const roster: SpanJobMember[] = [];
  for (const [index, member] of jobs.entries()) {
    const location = path + ".jobs." + index;
    const entry = recordAt(member, location);
    if (!entry.ok) return entry;
    const extra = onlyFields(entry.value, ["provider", "job"], location);
    if (extra) return extra;
    const provider = providerIdAt(entry.value.provider, location + ".provider");
    if (!provider.ok) return provider;
    const job = jobIdAt(entry.value.job, location + ".job");
    if (!job.ok) return job;
    if (roster.some(member => member.provider === provider.value || member.job === job.value)) {
      return fail(location, "invalid-value", "Span providers and jobs must be distinct.");
    }
    roster.push({ provider: provider.value, job: job.value });
  }
  return ok({ agentBytes, jobs: roster, ...(relays && { wire: spanWire }) });
}

export const encodeSpanPeerOpen = (open: SpanPeerOpen) => textEncoder.encode(JSON.stringify(open));

export function parseSpanPeerOpen(bytes: Uint8Array): SpanPeerOpen {
  const json = decodeJsonText(textDecoder.decode(bytes), { maxBytes: 512, maxNodes: 4 });
  const record = json.ok && recordAt(json.value, "$");
  if (!record || !record.ok || onlyFields(record.value, ["origin", "target", "owner"], "$")) {
    throw new TypeError("Invalid Span peer open");
  }
  const origin = jobIdAt(record.value.origin, "$.origin");
  const target = jobIdAt(record.value.target, "$.target");
  const owner = providerIdAt(record.value.owner, "$.owner");
  if (!origin.ok || !target.ok || !owner.ok) throw new TypeError("Invalid Span peer jobs or owner");
  return { origin: origin.value, target: target.value, owner: owner.value };
}

export interface SpanUsage {
  userMs: number;
  systemMs: number;
  maxRssKiB: number;
}

export type SpanAgentFrame = SpanHello | SpanSpawn
  /**
   * What the other members offer the origin: their vCPUs, and the processes they run, summed. A member counts its last
   * reading plus the processes the hub sent it that the reading cannot show. `routed` is how many of the origin's spawns
   * the hub had received when it built the frame. `running` counts all of them, so the origin adds only its later spawns.
   * `members` is the names those members advertised, which the origin matches FABRIC_SPAN_TARGET against.
   */
  | { t: "capacity"; remote: number; running: number; routed: number; members: string[] }
  /**
   * A member's reading of its own guest, the runnable tasks it shows. `started` is how many of the spawns the hub sent it,
   * in the order it received them, had started or failed to start when it took the reading. Members other than the origin
   * send it.
   */
  | { t: "load"; running: number; started: number }
  | { t: "in"; id: string; data: Uint8Array }
  | { t: "in-end"; id: string }
  | { t: "out"; id: string; fd: 1 | 2; data: Uint8Array }
  | { t: "out-end"; id: string; fd: 1 | 2 }
  | { t: "credit"; id: string; fd: 0 | 1 | 2; bytes: number }
  | { t: "closed"; id: string; fd: 1 | 2 }
  | { t: "signal"; id: string; signal: number }
  | { t: "stub-done"; id: string }
  | { t: "skip"; id: string; root: string }
  | ({ t: "exit"; id: string } & (
    { status: number } | { signal: number; lost?: true } | { error: string; neverStarted?: true }))
  | ({ t: "stats"; id: string; elapsedMs: number } & SpanUsage);

export type SpanFrame = SpanAgentFrame
  | { t: "links-ready" }
  | { t: "placed"; id: string; provider: ProviderId }
  | { t: "route-signal"; id: string; provider: ProviderId; signal: number }
  /** The span goes on without this member. The origin's provider sends it with an error when a link fails. The hub sends it to have the link dropped. */
  | { t: "member-lost"; provider: ProviderId; error?: string }
  | { t: "seal" | "retire"; id: string };

const text = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");
const nonempty = (value: unknown): value is string => text(value) && value.length > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
/** A span has at most 64 members, and the frame names all but the origin. */
const memberNames = (value: unknown): value is string[] => Array.isArray(value) && value.length < 64 && value.every(nonempty);
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const measurement = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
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

function control(value: unknown): SpanFrame | undefined {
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
    const remote = record.remote, running = record.running, routed = record.routed, members = record.members;
    if (only("remote", "running", "routed", "members") && integer(remote, 0) && integer(running, 0) && integer(routed, 0) &&
        memberNames(members)) {
      return { t, remote, running, routed, members };
    }
    return;
  }
  if (t === "load") {
    const running = record.running, started = record.started;
    if (only("running", "started") && integer(running, 0) && integer(started, 0)) return { t, running, started };
    return;
  }
  if (t === "member-lost") {
    const provider = providerIdAt(record.provider, "$.provider"), error = record.error;
    if (!only("provider", "error") || !provider.ok || error !== undefined && !nonempty(error)) return;
    return { t, provider: provider.value, ...(error !== undefined && { error }) };
  }
  const id = record.id;
  if (t === "links-ready") return only() ? { t } : undefined;
  if (!processId(id)) return;
  switch (t) {
    case "stub-done": case "seal": case "retire":
      return only("id") ? { t, id } : undefined;
    case "skip": return only("id", "root") && processId(record.root) ? { t, id, root: record.root } : undefined;
    case "placed": case "route-signal": {
      const provider = providerIdAt(record.provider, "$.provider");
      if (!provider.ok) return;
      if (t === "placed" && only("id", "provider")) return { t, id, provider: provider.value };
      if (t === "route-signal" && only("id", "provider", "signal") && integer(record.signal, 1, 64)) {
        return { t, id, provider: provider.value, signal: record.signal };
      }
      return;
    }
    case "spawn": {
      const { root, target, path, argv, env, cwd, stdin, sockets, supervise, uid, gid, groups, umask, rlimits } = record;
      if (stdin !== "null-device" && stdin !== "stream" && stdin !== "eof-pipe") return;
      if (only("id", "root", "target", "path", "argv", "env", "cwd", "stdin", "sockets", "supervise", "uid", "gid", "groups", "umask", "rlimits") && nonempty(path) &&
          (supervise === true ? root === undefined && target === undefined : processId(root)) && (target === undefined || nonempty(target)) &&
          (sockets === undefined || supervise === undefined && integer(sockets, 1, 7)) &&
          (stdin !== "eof-pipe" || supervise === undefined) &&
          ((typeof sockets === "number" && (sockets & 1) !== 0) === (supervise === undefined && stdin === "stream")) &&
          strings(argv) && nonempty(argv[0]) && strings(env) && text(cwd) && (cwd.startsWith("/") || (supervise === true && cwd === "")) &&
          (supervise === undefined || supervise === true) && (uid === undefined || linuxId(uid)) &&
          (gid === undefined || linuxId(gid)) && (groups === undefined || groupsArray(groups)) &&
          (umask === undefined || integer(umask, 0, 0o777)) && (rlimits === undefined || limitsArray(rlimits))) {
        return { t, id, ...(processId(root) && { root }), ...(target !== undefined && { target }), path, argv, env, cwd, stdin, ...(typeof sockets === "number" && { sockets }), ...(supervise && { supervise }), ...(uid !== undefined && { uid }),
          ...(gid !== undefined && { gid }), ...(groups !== undefined && { groups }), ...(umask !== undefined && { umask }),
          ...(rlimits !== undefined && { rlimits }) };
      }
      return;
    }
    case "in-end": return only("id") ? { t, id } : undefined;
    case "credit": {
      const { fd, bytes } = record;
      if (only("id", "fd", "bytes") && (fd === 0 || fd === 1 || fd === 2) && integer(bytes, 1, 0x7fffffff)) return { t, id, fd, bytes };
      return;
    }
    case "closed": case "out-end": {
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
      const { status, signal, error, lost, neverStarted } = record;
      if (only("id", "status") && integer(status, 0, 255)) return { t, id, status };
      if (only("id", "signal", "lost") && integer(signal, 1, 64) && (lost === undefined || lost === true && signal === 9)) {
        return { t, id, signal, ...(lost && { lost }) };
      }
      if (only("id", "error", "neverStarted") && nonempty(error) && (neverStarted === undefined || neverStarted === true)) {
        return { t, id, error, ...(neverStarted && { neverStarted }) };
      }
      return;
    }
    case "stats": {
      const userMs = record.userMs, systemMs = record.systemMs, elapsedMs = record.elapsedMs, maxRssKiB = record.maxRssKiB;
      if (only("id", "userMs", "systemMs", "elapsedMs", "maxRssKiB") && measurement(userMs) && measurement(systemMs) &&
          measurement(elapsedMs) && measurement(maxRssKiB)) {
        return { t, id, userMs, systemMs, elapsedMs, maxRssKiB };
      }
    }
  }
}

export function parseSpanControl(line: Uint8Array): SpanFrame {
  if (line.byteLength >= spanControlBytes) throw new TypeError("Span control frame exceeds 4194304 bytes including newline");
  const decoded = decodeJsonText(textDecoder.decode(line), {
    maxBytes: spanControlBytes, maxNodes: spanFrameNodes,
  });
  if (!decoded.ok) throw new TypeError(decoded.error.message);
  const parsed = control(decoded.value);
  if (!parsed) throw new TypeError("Invalid span frame");
  return parsed;
}

/** The returned parts borrow a data frame's payload until the write completes. */
export function spanFrameParts(frame: SpanFrame): Uint8Array[] {
  if (frame.t !== "in" && frame.t !== "out") {
    const line = textEncoder.encode(JSON.stringify(frame) + "\n");
    if (line.length > spanControlBytes) throw new TypeError("Span control frame exceeds 4194304 bytes including newline");
    return [line];
  }
  if (!processId(frame.id) || frame.data.length > spanDataBytes || !frame.data.length ||
      (frame.t === "out" && frame.fd !== 1 && frame.fd !== 2)) {
    throw new TypeError("Invalid span data frame");
  }
  const header = new Uint8Array(spanDataHeaderBytes);
  header[1] = frame.t === "in" ? 0 : frame.fd;
  new DataView(header.buffer).setUint32(2, frame.data.length, true);
  const id = frame.id.replaceAll("-", "");
  for (let i = 0; i < 16; i++) header[dataPrefixBytes + i] = Number.parseInt(id.slice(2 * i, 2 * i + 2), 16);
  return [header, frame.data];
}

function dataFrameBytes(prefix: Uint8Array, at: number): number {
  const size = new DataView(prefix.buffer, prefix.byteOffset + at, dataPrefixBytes).getUint32(2, true);
  if (prefix[at + 1]! > 2 || size === 0 || size > spanDataBytes) throw new TypeError("Invalid span data frame header");
  return spanDataHeaderBytes + size;
}

function parseData(frame: Uint8Array): SpanFrame {
  const fd = frame[1];
  let id = "";
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) id += "-";
    id += frame[dataPrefixBytes + i]!.toString(16).padStart(2, "0");
  }
  const data = frame.subarray(spanDataHeaderBytes);
  if (fd === 0) return { t: "in", id, data };
  if (fd === 1 || fd === 2) return { t: "out", id, fd, data };
  throw new TypeError("Invalid span data stream");
}

/** Incrementally reads complete frames from stable input chunks. Data views may outlive the callback. */
export class SpanFrameReader {
  #buffer = new Uint8Array(0);
  #used = 0;

  finish() {
    if (this.#used) throw new TypeError("Span transport ended mid-frame");
  }

  #append(part: Uint8Array, limit: number) {
    const size = this.#used + part.length;
    if (size > this.#buffer.length) {
      const buffer = new Uint8Array(Math.min(limit, Math.max(size, this.#buffer.length * 2)));
      buffer.set(this.#buffer.subarray(0, this.#used));
      this.#buffer = buffer;
    }
    this.#buffer.set(part, this.#used);
    this.#used = size;
  }

  push(bytes: Uint8Array, deliver: (frame: SpanFrame) => boolean | void) {
    let at = 0;
    while (at < bytes.length) {
      const binary = (this.#used ? this.#buffer[0] : bytes[at]) === 0;
      let take: number, complete: boolean, limit: number;
      if (binary) {
        // Read just enough to validate the length before allocating a fragmented frame.
        if (this.#used + bytes.length - at < dataPrefixBytes) {
          this.#append(bytes.subarray(at), dataPrefixBytes);
          return;
        }
        if (this.#used && this.#used < dataPrefixBytes) {
          const next = at + dataPrefixBytes - this.#used;
          this.#append(bytes.subarray(at, next), dataPrefixBytes);
          at = next;
        }
        limit = this.#used ? dataFrameBytes(this.#buffer, 0) : dataFrameBytes(bytes, at);
        take = Math.min(limit - this.#used, bytes.length - at);
        complete = take + this.#used === limit;
      } else {
        const lf = bytes.indexOf(10, at);
        complete = lf !== -1;
        take = complete ? lf + 1 - at : bytes.length - at;
        limit = spanControlBytes;
        const size = take + this.#used;
        if (size > limit || (size === limit && !complete)) {
          throw new TypeError("Span control frame exceeds 4194304 bytes including newline");
        }
      }
      let part = bytes.subarray(at, at + take);
      at += take;
      if (this.#used || !complete) {
        this.#append(part, limit);
        if (!complete) return;
        part = this.#buffer.subarray(0, this.#used);
        this.#buffer = new Uint8Array(0);
        this.#used = 0;
      }
      if (deliver(binary ? parseData(part) : parseSpanControl(part.subarray(0, -1))) === false) return;
    }
  }
}

export function spanExitCode(exit: SpanStatus): number {
  return "status" in exit ? exit.status : "signal" in exit ? 128 + exit.signal : 1;
}
