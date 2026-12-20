import { decodeJsonText } from "@fabric/contract";

/** The job states a settled record can carry. A settled job never reports starting, admitted, running or cancelling. */
export const settledStates = ["succeeded", "failed", "refused", "cancelled", "unknown", "lost", "killed", "queued", "detached"] as const;
export type SettledState = typeof settledStates[number];

export interface RegisteredRecord { type: "registered"; id: string }
export interface SettledRecord {
  type: "settled";
  id: string;
  state: SettledState;
  provider?: string;
  backend?: string;
  /** Bytes the command's stdout or stderr never received. History retention is separate and stays in fabric inspect. */
  clipped: { stdout: boolean; stderr: boolean };
  /** Present only when the guest confirmed its exit. */
  exitCode?: number;
}
export type JobRecord = RegisteredRecord | SettledRecord;

export const recordLineLimit = 4096;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeJobRecord(record: JobRecord) {
  const text = JSON.stringify(record);
  parseJobRecord(text);
  const line = Buffer.from(text + "\n");
  if (line.length > recordLineLimit) invalid(`a line exceeds ${recordLineLimit} bytes`);
  return line;
}

function invalid(detail: string): never {
  throw new Error(`Invalid job record from the Fabric CLI: ${detail}.`);
}

function exactKeys(value: object, required: readonly string[], optional: readonly string[] = []) {
  for (const key of required) if (!Object.hasOwn(value, key)) invalid(`missing ${key}`);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) invalid(`unexpected ${key}`);
}

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${what} is not an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string) {
  if (typeof value !== "string" || !value) invalid(`${what} is not a non-empty string`);
  return value;
}

export function parseJobRecord(line: string): JobRecord {
  const decoded = decodeJsonText(line, { maxBytes: recordLineLimit });
  if (!decoded.ok) invalid("not JSON");
  const value = object(decoded.value, "record");
  if (typeof value.id !== "string" || !uuid.test(value.id)) invalid("id is not a job ID");
  if (value.type === "registered") {
    exactKeys(value, ["type", "id"]);
    return { type: "registered", id: value.id };
  }
  if (value.type !== "settled") invalid("unknown type");
  exactKeys(value, ["type", "id", "state", "clipped"], ["provider", "backend", "exitCode"]);
  const state = settledStates.find(item => item === value.state) ?? invalid("unknown state");
  const clipped = object(value.clipped, "clipped");
  exactKeys(clipped, ["stdout", "stderr"]);
  if (typeof clipped.stdout !== "boolean" || typeof clipped.stderr !== "boolean") invalid("clipped is not boolean");
  const { exitCode } = value;
  if (exitCode !== undefined) {
    if (!Number.isInteger(exitCode) || (exitCode as number) < 0 || (exitCode as number) > 255) invalid("exitCode is not 0 to 255");
    if (state !== "succeeded" && state !== "failed") invalid(`a ${state} job has an exitCode`);
  }
  if (state === "succeeded" && exitCode !== 0) invalid("a succeeded job lacks exit 0");
  return {
    type: "settled", id: value.id, state, clipped: { stdout: clipped.stdout, stderr: clipped.stderr },
    ...(value.provider !== undefined && { provider: text(value.provider, "provider") }),
    ...(value.backend !== undefined && { backend: text(value.backend, "backend") }),
    ...(exitCode !== undefined && { exitCode: exitCode as number }),
  };
}

export function jobRecordReader() {
  let pending = Buffer.alloc(0);
  let id: string | undefined;
  let settled = false;
  function accept(record: JobRecord) {
    if (settled) invalid("a record follows the settlement");
    if (record.type === "registered") {
      if (id !== undefined) invalid("a second registration");
      id = record.id;
    } else {
      if (record.id !== id) invalid(id === undefined ? "a settlement before registration" : "a settlement for another job");
      settled = true;
    }
    return record;
  }
  return {
    push(bytes: Uint8Array) {
      pending = Buffer.concat([pending, bytes]);
      const records: JobRecord[] = [];
      for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10)) {
        if (end + 1 > recordLineLimit) invalid(`a line exceeds ${recordLineLimit} bytes`);
        let line;
        try { line = utf8.decode(pending.subarray(0, end)); } catch { invalid("not UTF-8"); }
        pending = pending.subarray(end + 1);
        records.push(accept(parseJobRecord(line)));
      }
      if (pending.length >= recordLineLimit) invalid(`a line exceeds ${recordLineLimit} bytes`);
      return records;
    },
    end() {
      if (pending.length) invalid("an unterminated line");
    },
  };
}
