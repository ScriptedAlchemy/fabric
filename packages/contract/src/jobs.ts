import { guestRootAt } from "./guest-root.ts";
import { jobTransfersAt } from "./transfer.ts";
import { absolutePathAt, exportNameAt, exportSnapshotAt, guestArchitectureAt, guestPlatform, jobIdAt, parseGuestPlatform, providerIdAt, sha256At,
  workspaceNameAt, workspacePathAt } from "./identifiers.ts";
import {
  arrayAt,
  booleanAt,
  checkJsonData,
  child,
  dictionary,
  fail,
  fieldAt,
  jsonParser,
  literalAt,
  numberAt,
  ok,
  onlyFields,
  optionalStringField,
  recordAt,
  stringArrayAt,
  stringAt,
  textWithoutNulAt,
} from "./validation.ts";
import type {
  Backend,
  BinaryInput,
  GuestJob,
  GuestJobInit,
  GuestReceipt,
  Job,
  JobStatusEvent,
  JobOutcome,
  Mount,
  OutputCapture,
  ParseResult,
  ProcessJob,
  ProcessJobInit,
  ProcessReceipt,
  Receipt,
  Refusal,
} from "./types.ts";

const backendKinds = ["native-vm", "wasm", "process"] as const;
const commonJobFields = ["command", "args", "env", "input", "cpus", "timeoutMs"] as const;
const guestJobFields = [
  ...commonJobFields,
  "isolation",
  "where",
  "backend",
  "memoryMiB",
  "cwd",
  "user",
  "mounts",
  "workspaceChanges",
  "workspaceEdits",
  "root",
  "architecture",
] as const;
const processJobFields = [...commonJobFields, "isolation", "where"] as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type JobCommon = Pick<Job, "command" | "args" | "env" | "input" | "cpus" | "timeoutMs">;

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64For(bytes: Uint8Array): string {
  const output: string[] = [];
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index]!;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const value = first * 65_536 + (second ?? 0) * 256 + (third ?? 0);
    output.push(base64Alphabet[(value >>> 18) & 63]!, base64Alphabet[(value >>> 12) & 63]!);
    output.push(second === undefined ? "=" : base64Alphabet[(value >>> 6) & 63]!);
    output.push(third === undefined ? "=" : base64Alphabet[value & 63]!);
  }
  return output.join("");
}

function wireInput(input: string | BinaryInput | Uint8Array): string | BinaryInput {
  return input instanceof Uint8Array ? { base64: base64For(input) } : input;
}

function wireJob(init: GuestJobInit | ProcessJobInit): unknown {
  const { input, ...job } = init;
  return input === undefined ? job : { ...job, input: wireInput(input) };
}

export function guestJob(init: GuestJobInit): ParseResult<GuestJob> {
  const parsed = parseJob(wireJob(init));
  if (!parsed.ok) return parsed;
  if (parsed.value.isolation !== "guest") return fail("$", "invalid-value", "guestJob accepts only a guest job.");
  return ok(parsed.value);
}

export function processJob(init: ProcessJobInit): ParseResult<ProcessJob> {
  const parsed = parseJob(wireJob(init));
  if (!parsed.ok) return parsed;
  if (parsed.value.isolation !== "process") return fail("$", "invalid-value", "processJob accepts only a process job.");
  return ok(parsed.value);
}

export function parseBackendAt(value: unknown, path: string): ParseResult<Backend> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const kindField = fieldAt(record.value, "kind", path);
  if (!kindField.ok) return kindField;
  const kind = literalAt(kindField.value, backendKinds, child(path, "kind"));
  if (!kind.ok) return kind;

  if (kind.value === "native-vm") {
    const unexpected = onlyFields(record.value, ["kind", "cost", "hypervisor", "nativeLinuxImage"], path);
    if (unexpected) return unexpected;
    const hypervisorField = fieldAt(record.value, "hypervisor", path);
    if (!hypervisorField.ok) return hypervisorField;
    const hypervisor = literalAt(hypervisorField.value, ["vz", "kvm"] as const, child(path, "hypervisor"));
    if (!hypervisor.ok) return hypervisor;
    const digestField = fieldAt(record.value, "nativeLinuxImage", path);
    if (!digestField.ok) return digestField;
    const nativeLinuxImage = sha256At(digestField.value, child(path, "nativeLinuxImage"));
    if (!nativeLinuxImage.ok) return nativeLinuxImage;
    const costField = fieldAt(record.value, "cost", path);
    if (!costField.ok) return costField;
    const cost = literalAt(costField.value, ["native"] as const, child(path, "cost"));
    if (!cost.ok) return cost;
    return ok({ kind: kind.value, cost: cost.value, hypervisor: hypervisor.value, nativeLinuxImage: nativeLinuxImage.value });
  }

  if (kind.value === "wasm") {
    const unexpected = onlyFields(record.value, ["kind", "cost", "wasmKernel", "jit"], path);
    if (unexpected) return unexpected;
    const digestField = fieldAt(record.value, "wasmKernel", path);
    if (!digestField.ok) return digestField;
    const wasmKernel = sha256At(digestField.value, child(path, "wasmKernel"));
    if (!wasmKernel.ok) return wasmKernel;
    const jitField = fieldAt(record.value, "jit", path);
    if (!jitField.ok) return jitField;
    const jit = booleanAt(jitField.value, child(path, "jit"));
    if (!jit.ok) return jit;
    const costField = fieldAt(record.value, "cost", path);
    if (!costField.ok) return costField;
    const cost = literalAt(costField.value, ["emulated"] as const, child(path, "cost"));
    if (!cost.ok) return cost;
    return ok({ kind: kind.value, cost: cost.value, wasmKernel: wasmKernel.value, jit: jit.value });
  }

  const unexpected = onlyFields(record.value, ["kind", "cost", "user"], path);
  if (unexpected) return unexpected;
  const userField = fieldAt(record.value, "user", path);
  if (!userField.ok) return userField;
  const user = stringAt(userField.value, child(path, "user"), true);
  if (!user.ok) return user;
  const costField = fieldAt(record.value, "cost", path);
  if (!costField.ok) return costField;
  const cost = literalAt(costField.value, ["host-user"] as const, child(path, "cost"));
  if (!cost.ok) return cost;
  return ok({ kind: kind.value, cost: cost.value, user: user.value });
}

export function parseMount(value: unknown): ParseResult<Mount> {
  const data = checkJsonData(value);
  return data.ok ? mountAt(data.value, "$") : data;
}

function mountAt(value: unknown, path: string): ParseResult<Mount> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["export", "at", "mode", "coherent", "snapshot"], path);
  if (unexpected) return unexpected;
  const exportField = fieldAt(record.value, "export", path);
  if (!exportField.ok) return exportField;
  const exportName = exportNameAt(exportField.value, child(path, "export"));
  if (!exportName.ok) return exportName;
  const atField = fieldAt(record.value, "at", path);
  if (!atField.ok) return atField;
  const at = absolutePathAt(atField.value, child(path, "at"));
  if (!at.ok) return at;
  const normalized = `/${at.value.split("/").filter(Boolean).join("/")}`;
  if (normalized === "/" || normalized.includes(",")) {
    return fail(child(path, "at"), "invalid-value", "Expected a non-root mount destination without a comma.");
  }
  const modeField = fieldAt(record.value, "mode", path);
  if (!modeField.ok) return modeField;
  const mode = literalAt(modeField.value, ["ro", "rw"] as const, child(path, "mode"));
  if (!mode.ok) return mode;
  const coherent = Object.hasOwn(record.value, "coherent");
  if (coherent && record.value.coherent !== true) return fail(child(path, "coherent"), "invalid-value", "Expected true or no field.");
  const snapshot = Object.hasOwn(record.value, "snapshot") ? exportSnapshotAt(record.value.snapshot, child(path, "snapshot")) : ok(undefined);
  if (!snapshot.ok) return snapshot;
  if (snapshot.value && mode.value !== "ro") return fail(child(path, "mode"), "invalid-value", "Snapshot mounts are read-only.");
  if (snapshot.value && coherent) return fail(child(path, "coherent"), "invalid-value", "Snapshot mounts use local caching.");
  return ok({ export: exportName.value, at: normalized as `/${string}`, mode: mode.value,
    ...(coherent && { coherent: true as const }), ...(snapshot.value && { snapshot: snapshot.value }) });
}

function mountsAt(value: unknown, path: string): ParseResult<Mount[]> {
  const mounts = arrayAt(value, path);
  if (!mounts.ok) return mounts;
  const parsed: Mount[] = [];
  const destinations = new Set<string>();
  for (const [index, mount] of mounts.value.entries()) {
    const at = child(path, index);
    const result = mountAt(mount, at);
    if (!result.ok) return result;
    if (destinations.has(result.value.at)) {
      return fail(child(at, "at"), "invalid-value", "Mount destinations must be unique.");
    }
    destinations.add(result.value.at);
    parsed.push(result.value);
  }
  return ok(parsed);
}

function binaryInputAt(value: unknown, path: string): ParseResult<BinaryInput> {
  const binary = recordAt(value, path);
  if (!binary.ok) return binary;
  const unexpected = onlyFields(binary.value, ["base64"], path);
  if (unexpected) return unexpected;
  const base64Field = fieldAt(binary.value, "base64", path);
  if (!base64Field.ok) return base64Field;
  const base64 = stringAt(base64Field.value, child(path, "base64"));
  if (!base64.ok) return base64;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64.value)) {
    return fail(child(path, "base64"), "invalid-value", "Expected padded base64 text.");
  }
  return ok({ base64: base64.value });
}

function parseJobCommon(record: Record<string, unknown>, path: string): ParseResult<Mutable<JobCommon>> {
  const commandField = fieldAt(record, "command", path);
  if (!commandField.ok) return commandField;
  const command = textWithoutNulAt(commandField.value, child(path, "command"), true);
  if (!command.ok) return command;
  const job: Mutable<JobCommon> = { command: command.value };

  if (Object.hasOwn(record, "args")) {
    const args = stringArrayAt(record.args, child(path, "args"));
    if (!args.ok) return args;
    job.args = args.value;
  }
  if (Object.hasOwn(record, "env")) {
    const env = recordAt(record.env, child(path, "env"));
    if (!env.ok) return env;
    const values: [string, string][] = [];
    for (const key of Object.keys(env.value)) {
      const keyPath = child(child(path, "env"), key);
      const parsedKey = textWithoutNulAt(key, keyPath, true);
      if (!parsedKey.ok) return parsedKey;
      if (parsedKey.value.includes("=")) {
        return fail(keyPath, "invalid-value", "Environment names must not contain '='.");
      }
      const parsed = textWithoutNulAt(env.value[key], keyPath);
      if (!parsed.ok) return parsed;
      values.push([key, parsed.value]);
    }
    job.env = dictionary(values);
  }
  if (Object.hasOwn(record, "input")) {
    const input = record.input;
    if (typeof input === "string") {
      const parsed = stringAt(input, child(path, "input"));
      if (!parsed.ok) return parsed;
      job.input = parsed.value;
    } else {
      const inputPath = child(path, "input");
      const binary = binaryInputAt(input, inputPath);
      if (!binary.ok) return binary;
      job.input = binary.value;
    }
  }
  if (Object.hasOwn(record, "cpus")) {
    const cpus = numberAt(record.cpus, child(path, "cpus"), { integer: true, minimum: 1 });
    if (!cpus.ok) return cpus;
    job.cpus = cpus.value;
  }
  if (Object.hasOwn(record, "timeoutMs")) {
    const timeoutMs = numberAt(record.timeoutMs, child(path, "timeoutMs"), { integer: true, minimum: 1 });
    if (!timeoutMs.ok) return timeoutMs;
    job.timeoutMs = timeoutMs.value;
  }
  return ok(job);
}

export function parseWorkspaceChanges(value: unknown, path = "$"): ParseResult<readonly string[]> {
  const paths = stringArrayAt(value, path);
  if (!paths.ok) return paths;
  const utf8 = new TextEncoder();
  const selected = new Set(paths.value);
  if (selected.size !== paths.value.length) {
    return fail(path, "invalid-value", "Select distinct workspace paths.");
  }
  for (const name of selected) {
    const parts = name.split("/");
    if (/[\\\0\uD800-\uDFFF]/u.test(name) || name !== name.normalize("NFC") || utf8.encode(name).length >= 4096 ||
        parts.some(part => !part || part === "." || part === ".." || utf8.encode(part).length > 255)) {
      return fail(path, "invalid-value", "Expected normalized relative workspace paths.");
    }
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
      if (selected.has(name.slice(0, i))) return fail(path, "invalid-value", "Workspace selections overlap.");
    }
  }
  return ok(Object.freeze([...selected]));
}

function parseGuestJob(record: Record<string, unknown>, path: string): ParseResult<GuestJob> {
  const unexpected = onlyFields(record, guestJobFields, path);
  if (unexpected) return unexpected;
  const common = parseJobCommon(record, path);
  if (!common.ok) return common;
  const whereField = fieldAt(record, "where", path);
  if (!whereField.ok) return whereField;
  const wherePath = child(path, "where");
  const whereRecord = recordAt(whereField.value, wherePath);
  if (!whereRecord.ok) return whereRecord;
  const kindField = fieldAt(whereRecord.value, "kind", wherePath);
  if (!kindField.ok) return kindField;
  const kind = literalAt(kindField.value, ["here", "any", "provider"] as const, child(wherePath, "kind"));
  if (!kind.ok) return kind;

  let where: GuestJob["where"];
  if (kind.value === "provider") {
    const unexpectedWhere = onlyFields(whereRecord.value, ["kind", "id"], wherePath);
    if (unexpectedWhere) return unexpectedWhere;
    const idField = fieldAt(whereRecord.value, "id", wherePath);
    if (!idField.ok) return idField;
    const id = providerIdAt(idField.value, child(wherePath, "id"));
    if (!id.ok) return id;
    where = { kind: kind.value, id: id.value };
  } else {
    const unexpectedWhere = onlyFields(whereRecord.value, ["kind"], wherePath);
    if (unexpectedWhere) return unexpectedWhere;
    where = { kind: kind.value };
  }

  const job: Mutable<GuestJob> = { ...common.value, isolation: "guest", where };
  if (Object.hasOwn(record, "backend")) {
    const backend = literalAt(record.backend, ["native-vm", "wasm"] as const, child(path, "backend"));
    if (!backend.ok) return backend;
    job.backend = backend.value;
  }
  if (Object.hasOwn(record, "memoryMiB")) {
    const memoryMiB = numberAt(record.memoryMiB, child(path, "memoryMiB"), { integer: true, minimum: 1 });
    if (!memoryMiB.ok) return memoryMiB;
    job.memoryMiB = memoryMiB.value;
  }
  if (Object.hasOwn(record, "cwd")) {
    const cwd = absolutePathAt(record.cwd, child(path, "cwd"));
    if (!cwd.ok) return cwd;
    job.cwd = cwd.value;
  }
  if (Object.hasOwn(record, "user")) {
    if (typeof record.user === "string") {
      const user = stringAt(record.user, child(path, "user"), true);
      if (!user.ok) return user;
      job.user = user.value;
    } else {
      const user = numberAt(record.user, child(path, "user"), { integer: true, minimum: 0 });
      if (!user.ok) return user;
      job.user = user.value;
    }
  }
  if (Object.hasOwn(record, "mounts")) {
    const mounts = mountsAt(record.mounts, child(path, "mounts"));
    if (!mounts.ok) return mounts;
    job.mounts = mounts.value;
  }
  if (Object.hasOwn(record, "root")) {
    const rootPath = child(path, "root");
    if (where.kind === "here" || job.backend === "wasm") {
      return fail(rootPath, "invalid-value", "A fleet root needs native-vm fleet placement.");
    }
    const root = guestRootAt(record.root, rootPath);
    if (!root.ok) return root;
    job.root = root.value;
  }
  if (Object.hasOwn(record, "workspaceChanges")) {
    const at = child(path, "workspaceChanges");
    if (!job.root || job.cwd !== "/workspace" || job.mounts?.length !== 1 ||
        job.mounts[0]?.at !== "/out" || job.mounts[0].mode !== "rw") {
      return fail(at, "invalid-value", "Workspace changes require a fleet root, cwd /workspace and one writable /out mount.");
    }
    const changes = parseWorkspaceChanges(record.workspaceChanges, at);
    if (!changes.ok) return changes;
    job.workspaceChanges = changes.value;
  }
  if (Object.hasOwn(record, "workspaceEdits")) {
    const at = child(path, "workspaceEdits");
    const items = arrayAt(record.workspaceEdits, at);
    if (!items.ok) return items;
    if (!job.workspaceChanges || !items.value.length || items.value.length > 128) {
      return fail(at, "invalid-value", "Expected 1 to 128 file edits on a workspace job.");
    }
    const edits = [];
    for (const [i, item] of items.value.entries()) {
      const where = child(at, i);
      const entry = recordAt(item, where);
      if (!entry.ok) return entry;
      const extra = onlyFields(entry.value, ["path", "base64"], where);
      if (extra) return extra;
      const name = stringAt(entry.value.path, child(where, "path"));
      if (!name.ok) return name;
      const data = binaryInputAt({ base64: entry.value.base64 }, where);
      if (!data.ok) return data;
      edits.push({ path: name.value, base64: data.value.base64 });
    }
    const names = parseWorkspaceChanges(edits.map(edit => edit.path), at);
    if (!names.ok) return names;
    if (new TextEncoder().encode(JSON.stringify(edits)).length > 256 * 1024) {
      return fail(at, "invalid-value", "Workspace edits exceed 256 KiB.");
    }
    job.workspaceEdits = edits;
  }
  if (Object.hasOwn(record, "architecture")) {
    if (where.kind === "here" || job.backend === "wasm") {
      return fail(child(path, "architecture"), "invalid-value", "An architecture selects a native-vm guest on a fleet provider.");
    }
    const architecture = guestArchitectureAt(record.architecture, child(path, "architecture"));
    if (!architecture.ok) return architecture;
    job.architecture = architecture.value;
  }
  return ok(job);
}

export function parseJob(value: unknown): ParseResult<Job> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const isolationField = fieldAt(record.value, "isolation", path);
  if (!isolationField.ok) return isolationField;
  const isolation = literalAt(isolationField.value, ["guest", "process"] as const, child(path, "isolation"));
  if (!isolation.ok) return isolation;
  if (isolation.value === "guest") return parseGuestJob(record.value, path);

  const unexpected = onlyFields(record.value, processJobFields, path);
  if (unexpected) return unexpected;
  const common = parseJobCommon(record.value, path);
  if (!common.ok) return common;
  const whereField = fieldAt(record.value, "where", path);
  if (!whereField.ok) return whereField;
  const wherePath = child(path, "where");
  const whereRecord = recordAt(whereField.value, wherePath);
  if (!whereRecord.ok) return whereRecord;
  const unexpectedWhere = onlyFields(whereRecord.value, ["kind", "cwd"], wherePath);
  if (unexpectedWhere) return unexpectedWhere;
  const kindField = fieldAt(whereRecord.value, "kind", wherePath);
  if (!kindField.ok) return kindField;
  const kind = literalAt(kindField.value, ["workspace"] as const, child(wherePath, "kind"));
  if (!kind.ok) return kind;
  const cwdField = fieldAt(whereRecord.value, "cwd", wherePath);
  if (!cwdField.ok) return cwdField;
  const cwd = workspacePathAt(cwdField.value, child(wherePath, "cwd"));
  if (!cwd.ok) return cwd;
  return ok({ ...common.value, isolation: "process", where: { kind: kind.value, cwd: cwd.value } });
}

function parseReceiptCommon(record: Record<string, unknown>, path: string) {
  const jobField = fieldAt(record, "job", path);
  if (!jobField.ok) return jobField;
  const job = jobIdAt(jobField.value, child(path, "job"));
  if (!job.ok) return job;

  const providerField = fieldAt(record, "provider", path);
  if (!providerField.ok) return providerField;
  const providerPath = child(path, "provider");
  const providerRecord = recordAt(providerField.value, providerPath);
  if (!providerRecord.ok) return providerRecord;
  const unexpectedProvider = onlyFields(providerRecord.value, ["id", "name"], providerPath);
  if (unexpectedProvider) return unexpectedProvider;
  const idField = fieldAt(providerRecord.value, "id", providerPath);
  if (!idField.ok) return idField;
  const id = providerIdAt(idField.value, child(providerPath, "id"));
  if (!id.ok) return id;
  const nameField = fieldAt(providerRecord.value, "name", providerPath);
  if (!nameField.ok) return nameField;
  const name = stringAt(nameField.value, child(providerPath, "name"), true);
  if (!name.ok) return name;

  const timingsField = fieldAt(record, "timings", path);
  if (!timingsField.ok) return timingsField;
  const timingsPath = child(path, "timings");
  const timingsRecord = recordAt(timingsField.value, timingsPath);
  if (!timingsRecord.ok) return timingsRecord;
  const unexpectedTimings = onlyFields(timingsRecord.value, ["queuedMs", "bootMs", "execMs", "stopMs", "startupMs"], timingsPath);
  if (unexpectedTimings) return unexpectedTimings;
  const timingValues: Record<string, number> = {};
  for (const key of ["queuedMs", "bootMs", "execMs", "stopMs"] as const) {
    const field = fieldAt(timingsRecord.value, key, timingsPath);
    if (!field.ok) return field;
    const timing = numberAt(field.value, child(timingsPath, key), { minimum: 0 });
    if (!timing.ok) return timing;
    timingValues[key] = timing.value;
  }

  const startup = Object.hasOwn(timingsRecord.value, "startupMs")
    ? numberAt(timingsRecord.value.startupMs, child(timingsPath, "startupMs"), { minimum: 0 })
    : ok(undefined);
  if (!startup.ok) return startup;

  const decidedField = fieldAt(record, "decided", path);
  if (!decidedField.ok) return decidedField;
  const decidedPath = child(path, "decided");
  const decidedRecord = recordAt(decidedField.value, decidedPath);
  if (!decidedRecord.ok) return decidedRecord;
  const unexpectedDecisions = onlyFields(decidedRecord.value, ["provider", "backend"], decidedPath);
  if (unexpectedDecisions) return unexpectedDecisions;
  const providerDecisionField = fieldAt(decidedRecord.value, "provider", decidedPath);
  if (!providerDecisionField.ok) return providerDecisionField;
  const providerDecision = literalAt(
    providerDecisionField.value,
    ["pinned", "workspace-owner", "first-fit"] as const,
    child(decidedPath, "provider"),
  );
  if (!providerDecision.ok) return providerDecision;
  const backendDecisionField = fieldAt(decidedRecord.value, "backend", decidedPath);
  if (!backendDecisionField.ok) return backendDecisionField;
  const backendDecision = literalAt(
    backendDecisionField.value,
    ["pinned", "provider-rule"] as const,
    child(decidedPath, "backend"),
  );
  if (!backendDecision.ok) return backendDecision;

  let undelivered: { stdout: number; stderr: number } | undefined;
  if (Object.hasOwn(record, "undelivered")) {
    const undeliveredPath = child(path, "undelivered");
    const undeliveredRecord = recordAt(record.undelivered, undeliveredPath);
    if (!undeliveredRecord.ok) return undeliveredRecord;
    const unexpectedUndelivered = onlyFields(undeliveredRecord.value, ["stdout", "stderr"], undeliveredPath);
    if (unexpectedUndelivered) return unexpectedUndelivered;
    const bytes: Record<string, number> = {};
    for (const key of ["stdout", "stderr"] as const) {
      const field = fieldAt(undeliveredRecord.value, key, undeliveredPath);
      if (!field.ok) return field;
      const count = numberAt(field.value, child(undeliveredPath, key), { integer: true, minimum: 0 });
      if (!count.ok) return count;
      bytes[key] = count.value;
    }
    undelivered = { stdout: bytes.stdout!, stderr: bytes.stderr! };
  }

  return ok({
    job: job.value,
    provider: { id: id.value, name: name.value },
    timings: {
      ...(startup.value !== undefined && { startupMs: startup.value }),
      queuedMs: timingValues.queuedMs!,
      bootMs: timingValues.bootMs!,
      execMs: timingValues.execMs!,
      stopMs: timingValues.stopMs!,
    },
    decided: { provider: providerDecision.value, backend: backendDecision.value },
    ...(undelivered && { undelivered }),
  });
}

export function parseReceipt(value: unknown): ParseResult<Receipt> {
  const data = checkJsonData(value);
  if (!data.ok) return data;
  return parseReceiptData(data.value, "$");
}

function parseReceiptData(value: unknown, path: string): ParseResult<Receipt> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const kindField = fieldAt(record.value, "kind", path);
  if (!kindField.ok) return kindField;
  const kind = literalAt(kindField.value, ["guest", "process"] as const, child(path, "kind"));
  if (!kind.ok) return kind;
  const commonFields = ["kind", "job", "provider", "backend", "timings", "decided", "transfers", "undelivered"] as const;
  const unexpected = onlyFields(
    record.value,
    kind.value === "guest" ? [...commonFields, "placement", "fallback", "root", "mounts"] : [...commonFields, "cwd"],
    path,
  );
  if (unexpected) return unexpected;
  const common = parseReceiptCommon(record.value, path);
  if (!common.ok) return common;
  const transferField = fieldAt(record.value, "transfers", path);
  if (!transferField.ok) return transferField;
  const transfers = jobTransfersAt(transferField.value, child(path, "transfers"), kind.value === "process");
  if (!transfers.ok) return transfers;
  const backendField = fieldAt(record.value, "backend", path);
  if (!backendField.ok) return backendField;
  const backend = parseBackendAt(backendField.value, child(path, "backend"));
  if (!backend.ok) return backend;

  if (kind.value === "guest") {
    if (backend.value.kind === "process") {
      return fail(child(path, "backend.kind"), "invalid-value", "A guest receipt requires a guest backend.");
    }
    const placementField = fieldAt(record.value, "placement", path);
    if (!placementField.ok) return placementField;
    const placementPath = child(path, "placement");
    const placementRecord = recordAt(placementField.value, placementPath);
    if (!placementRecord.ok) return placementRecord;
    const unexpectedPlacement = onlyFields(placementRecord.value, ["onlineCpus", "cpuList", "memoryMiB"], placementPath);
    if (unexpectedPlacement) return unexpectedPlacement;
    const cpusField = fieldAt(placementRecord.value, "onlineCpus", placementPath);
    if (!cpusField.ok) return cpusField;
    const onlineCpus = numberAt(cpusField.value, child(placementPath, "onlineCpus"), { integer: true, minimum: 1 });
    if (!onlineCpus.ok) return onlineCpus;
    const cpuListField = fieldAt(placementRecord.value, "cpuList", placementPath);
    if (!cpuListField.ok) return cpuListField;
    const cpuList = stringAt(cpuListField.value, child(placementPath, "cpuList"), true);
    if (!cpuList.ok) return cpuList;
    const memoryField = fieldAt(placementRecord.value, "memoryMiB", placementPath);
    if (!memoryField.ok) return memoryField;
    const memoryMiB = numberAt(memoryField.value, child(placementPath, "memoryMiB"), { integer: true, minimum: 1 });
    if (!memoryMiB.ok) return memoryMiB;
    let fallback: GuestReceipt["fallback"];
    if (Object.hasOwn(record.value, "fallback")) {
      const fallbackPath = child(path, "fallback");
      if (backend.value.kind !== "wasm") return fail(fallbackPath, "invalid-value", "Only a Wasm guest receipt records a native-vm fallback.");
      const fallbackRecord = recordAt(record.value.fallback, fallbackPath);
      if (!fallbackRecord.ok) return fallbackRecord;
      const unexpectedFallback = onlyFields(fallbackRecord.value, ["from", "why"], fallbackPath);
      if (unexpectedFallback) return unexpectedFallback;
      const fromField = fieldAt(fallbackRecord.value, "from", fallbackPath);
      if (!fromField.ok) return fromField;
      const from = literalAt(fromField.value, ["native-vm"] as const, child(fallbackPath, "from"));
      if (!from.ok) return from;
      const whyField = fieldAt(fallbackRecord.value, "why", fallbackPath);
      if (!whyField.ok) return whyField;
      const why = stringAt(whyField.value, child(fallbackPath, "why"), true);
      if (!why.ok) return why;
      fallback = { from: from.value, why: why.value };
    }
    let root: GuestReceipt["root"];
    if (Object.hasOwn(record.value, "root")) {
      const rootPath = child(path, "root");
      if (backend.value.kind !== "native-vm") return fail(rootPath, "invalid-value", "Only a native-vm guest receipt records a root.");
      const rootRecord = recordAt(record.value.root, rootPath);
      if (!rootRecord.ok) return rootRecord;
      const cacheField = fieldAt(rootRecord.value, "cache", rootPath);
      if (!cacheField.ok) return cacheField;
      const cache = literalAt(cacheField.value, ["hit", "miss"] as const, child(rootPath, "cache"));
      if (!cache.ok) return cache;
      const unexpectedRoot = onlyFields(rootRecord.value, cache.value === "miss" ? ["sha256", "cache", "buildMs", "image"] : ["sha256", "cache", "image"], rootPath);
      if (unexpectedRoot) return unexpectedRoot;
      const digestField = fieldAt(rootRecord.value, "sha256", rootPath);
      if (!digestField.ok) return digestField;
      const digest = sha256At(digestField.value, child(rootPath, "sha256"));
      if (!digest.ok) return digest;
      let image: NonNullable<GuestReceipt["root"]>["image"];
      if (Object.hasOwn(rootRecord.value, "image")) {
        const imagePath = child(rootPath, "image");
        const description = recordAt(rootRecord.value.image, imagePath);
        if (!description.ok) return description;
        const unexpectedImage = onlyFields(description.value, ["reference", "identity", "platform"], imagePath);
        if (unexpectedImage) return unexpectedImage;
        const reference = textWithoutNulAt(description.value.reference, child(imagePath, "reference"));
        if (!reference.ok) return reference;
        if (!reference.value || /\s/.test(reference.value)) return fail(child(imagePath, "reference"), "invalid-value", "Expected an image reference.");
        const identity = description.value.identity;
        if (typeof identity !== "string" || !identity.startsWith("sha256:")) {
          return fail(child(imagePath, "identity"), "invalid-value", "Expected a sha256-prefixed image identity.");
        }
        const imageDigest = sha256At(identity.slice(7), child(imagePath, "identity"));
        if (!imageDigest.ok) return imageDigest;
        const platformField = fieldAt(description.value, "platform", imagePath);
        if (!platformField.ok) return platformField;
        const architecture = parseGuestPlatform(platformField.value);
        if (!architecture.ok) return fail(child(imagePath, "platform"), "invalid-value", architecture.error.message);
        image = { reference: reference.value, identity: `sha256:${imageDigest.value}`, platform: guestPlatform(architecture.value) };
      }
      if (cache.value === "miss") {
        const buildField = fieldAt(rootRecord.value, "buildMs", rootPath);
        if (!buildField.ok) return buildField;
        const buildMs = numberAt(buildField.value, child(rootPath, "buildMs"), { minimum: 0 });
        if (!buildMs.ok) return buildMs;
        root = { sha256: digest.value, cache: "miss", buildMs: buildMs.value, ...(image && { image }) };
      } else root = { sha256: digest.value, cache: "hit", ...(image && { image }) };
    }
    const mounts = Object.hasOwn(record.value, "mounts") ? mountsAt(record.value.mounts, child(path, "mounts")) : ok(undefined);
    if (!mounts.ok) return mounts;
    const receipt: GuestReceipt = {
      ...common.value,
      transfers: transfers.value,
      kind: "guest",
      backend: backend.value,
      placement: { onlineCpus: onlineCpus.value, cpuList: cpuList.value, memoryMiB: memoryMiB.value },
      ...(fallback && { fallback }),
      ...(root && { root }),
      ...(mounts.value && { mounts: mounts.value }),
    };
    return ok(receipt);
  }

  if (backend.value.kind !== "process") {
    return fail(child(path, "backend.kind"), "invalid-value", "A process receipt requires the process backend.");
  }
  const cwdField = fieldAt(record.value, "cwd", path);
  if (!cwdField.ok) return cwdField;
  const cwd = workspacePathAt(cwdField.value, child(path, "cwd"));
  if (!cwd.ok) return cwd;
  const receipt: ProcessReceipt = { ...common.value, transfers: transfers.value, kind: "process", backend: backend.value, cwd: cwd.value };
  return ok(receipt);
}

function parseRefusal(value: unknown, path: string): ParseResult<Refusal> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const kindField = fieldAt(record.value, "kind", path);
  if (!kindField.ok) return kindField;
  const kind = literalAt(
    kindField.value,
    ["no-fit", "no-owner", "backend-unavailable", "mount-denied", "ambiguous-owner", "owner-unavailable", "provider-mismatch"] as const,
    child(path, "kind"),
  );
  if (!kind.ok) return kind;

  if (kind.value === "no-fit") {
    const unexpected = onlyFields(record.value, ["kind", "providers"], path);
    if (unexpected) return unexpected;
    const providersField = fieldAt(record.value, "providers", path);
    if (!providersField.ok) return providersField;
    const providers = arrayAt(providersField.value, child(path, "providers"));
    if (!providers.ok) return providers;
    const parsed: { name: string; state: string; why: string; fix?: string }[] = [];
    for (const [index, provider] of providers.value.entries()) {
      const providerPath = child(child(path, "providers"), index);
      const item = recordAt(provider, providerPath);
      if (!item.ok) return item;
      const unexpectedProvider = onlyFields(item.value, ["name", "state", "why", "fix"], providerPath);
      if (unexpectedProvider) return unexpectedProvider;
      const values: { name: string; state: string; why: string; fix?: string } = { name: "", state: "", why: "" };
      for (const key of ["name", "state", "why"] as const) {
        const field = fieldAt(item.value, key, providerPath);
        if (!field.ok) return field;
        const text = stringAt(field.value, child(providerPath, key), true);
        if (!text.ok) return text;
        values[key] = text.value;
      }
      const fix = optionalStringField(item.value, "fix", providerPath);
      if (!fix.ok) return fix;
      if (fix.value !== undefined) values.fix = fix.value;
      parsed.push(values);
    }
    return ok({ kind: kind.value, providers: parsed });
  }

  if (kind.value === "no-owner") {
    const unexpected = onlyFields(record.value, ["kind", "cwd", "workspaces"], path);
    if (unexpected) return unexpected;
    const cwdField = fieldAt(record.value, "cwd", path);
    if (!cwdField.ok) return cwdField;
    const cwd = absolutePathAt(cwdField.value, child(path, "cwd"));
    if (!cwd.ok) return cwd;
    const workspacesField = fieldAt(record.value, "workspaces", path);
    if (!workspacesField.ok) return workspacesField;
    const workspaces = arrayAt(workspacesField.value, child(path, "workspaces"));
    if (!workspaces.ok) return workspaces;
    const parsed = [];
    for (const [index, workspace] of workspaces.value.entries()) {
      const result = workspacePathAt(workspace, child(child(path, "workspaces"), index));
      if (!result.ok) return result;
      parsed.push(result.value);
    }
    return ok({ kind: kind.value, cwd: cwd.value, workspaces: parsed });
  }

  if (kind.value === "backend-unavailable") {
    const unexpected = onlyFields(record.value, ["kind", "backend", "why", "fix"], path);
    if (unexpected) return unexpected;
    const backendField = fieldAt(record.value, "backend", path);
    if (!backendField.ok) return backendField;
    const backend = literalAt(backendField.value, backendKinds, child(path, "backend"));
    if (!backend.ok) return backend;
    const whyField = fieldAt(record.value, "why", path);
    if (!whyField.ok) return whyField;
    const why = stringAt(whyField.value, child(path, "why"), true);
    if (!why.ok) return why;
    const fix = optionalStringField(record.value, "fix", path);
    if (!fix.ok) return fix;
    return ok({ kind: kind.value, backend: backend.value, why: why.value, ...(fix.value === undefined ? {} : { fix: fix.value }) });
  }

  if (kind.value === "ambiguous-owner") {
    const unexpected = onlyFields(record.value, ["kind", "workspace", "providers"], path);
    if (unexpected) return unexpected;
    const workspaceField = fieldAt(record.value, "workspace", path);
    if (!workspaceField.ok) return workspaceField;
    const workspace = workspaceNameAt(workspaceField.value, child(path, "workspace"));
    if (!workspace.ok) return workspace;
    const providersField = fieldAt(record.value, "providers", path);
    if (!providersField.ok) return providersField;
    const providers = arrayAt(providersField.value, child(path, "providers"));
    if (!providers.ok) return providers;
    if (providers.value.length < 2) {
      return fail(child(path, "providers"), "invalid-value", "An ambiguous workspace needs at least two owners.");
    }
    const parsed = [];
    const seen = new Set<string>();
    for (let index = 0; index < providers.value.length; index++) {
      const provider = providerIdAt(providers.value[index], child(child(path, "providers"), index));
      if (!provider.ok) return provider;
      if (seen.has(provider.value)) {
        return fail(child(child(path, "providers"), index), "invalid-value", "Workspace owners must be unique.");
      }
      seen.add(provider.value);
      parsed.push(provider.value);
    }
    return ok({ kind: kind.value, workspace: workspace.value, providers: parsed });
  }

  if (kind.value === "owner-unavailable") {
    const unexpected = onlyFields(record.value, ["kind", "workspace", "provider", "state", "why"], path);
    if (unexpected) return unexpected;
    const workspaceField = fieldAt(record.value, "workspace", path);
    if (!workspaceField.ok) return workspaceField;
    const workspace = workspaceNameAt(workspaceField.value, child(path, "workspace"));
    if (!workspace.ok) return workspace;
    const providerField = fieldAt(record.value, "provider", path);
    if (!providerField.ok) return providerField;
    const provider = providerIdAt(providerField.value, child(path, "provider"));
    if (!provider.ok) return provider;
    const stateField = fieldAt(record.value, "state", path);
    if (!stateField.ok) return stateField;
    const state = literalAt(
      stateField.value,
      ["unreachable"] as const,
      child(path, "state"),
    );
    if (!state.ok) return state;
    const whyField = fieldAt(record.value, "why", path);
    if (!whyField.ok) return whyField;
    const why = stringAt(whyField.value, child(path, "why"), true);
    if (!why.ok) return why;
    return ok({ kind: kind.value, workspace: workspace.value, provider: provider.value, state: state.value, why: why.value });
  }

  if (kind.value === "provider-mismatch") {
    const unexpected = onlyFields(record.value, ["kind", "pinned", "requested"], path);
    if (unexpected) return unexpected;
    const pinnedField = fieldAt(record.value, "pinned", path);
    if (!pinnedField.ok) return pinnedField;
    const pinned = providerIdAt(pinnedField.value, child(path, "pinned"));
    if (!pinned.ok) return pinned;
    const requestedField = fieldAt(record.value, "requested", path);
    if (!requestedField.ok) return requestedField;
    const requested = providerIdAt(requestedField.value, child(path, "requested"));
    if (!requested.ok) return requested;
    if (pinned.value === requested.value) {
      return fail(child(path, "requested"), "invalid-value", "A provider mismatch needs two different providers.");
    }
    return ok({ kind: kind.value, pinned: pinned.value, requested: requested.value });
  }

  const unexpected = onlyFields(record.value, ["kind", "export", "why"], path);
  if (unexpected) return unexpected;
  const exportField = fieldAt(record.value, "export", path);
  if (!exportField.ok) return exportField;
  const exportName = exportNameAt(exportField.value, child(path, "export"));
  if (!exportName.ok) return exportName;
  const whyField = fieldAt(record.value, "why", path);
  if (!whyField.ok) return whyField;
  const why = stringAt(whyField.value, child(path, "why"), true);
  if (!why.ok) return why;
  return ok({ kind: kind.value, export: exportName.value, why: why.value });
}

export function parseJobEvent(value: unknown): ParseResult<JobStatusEvent> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const typeField = fieldAt(record.value, "type", path);
  if (!typeField.ok) return typeField;
  const type = literalAt(typeField.value, ["accepted", "booted", "stopped"] as const, child(path, "type"));
  if (!type.ok) return type;

  if (type.value === "accepted") {
    const unexpected = onlyFields(record.value, ["type", "job", "provider"], path);
    if (unexpected) return unexpected;
    const jobField = fieldAt(record.value, "job", path);
    if (!jobField.ok) return jobField;
    const job = jobIdAt(jobField.value, child(path, "job"));
    if (!job.ok) return job;
    const providerField = fieldAt(record.value, "provider", path);
    if (!providerField.ok) return providerField;
    const provider = providerIdAt(providerField.value, child(path, "provider"));
    if (!provider.ok) return provider;
    return ok({ type: type.value, job: job.value, provider: provider.value });
  }

  if (type.value === "booted") {
    const unexpected = onlyFields(record.value, ["type", "backend"], path);
    if (unexpected) return unexpected;
    const backendField = fieldAt(record.value, "backend", path);
    if (!backendField.ok) return backendField;
    const backend = parseBackendAt(backendField.value, child(path, "backend"));
    if (!backend.ok) return backend;
    return ok({ type: type.value, backend: backend.value });
  }

  const unexpected = onlyFields(record.value, ["type"], path);
  if (unexpected) return unexpected;
  return ok({ type: type.value });
}

export const MAX_CAPTURED_OUTPUT_UNITS = 1_048_576;

export function captureOutput(): OutputCapture {
  const output = {
    stdout: { text: "", truncated: false, decoder: new TextDecoder("utf-8", { ignoreBOM: true }) },
    stderr: { text: "", truncated: false, decoder: new TextDecoder("utf-8", { ignoreBOM: true }) },
  };

  function appendText(stream: "stdout" | "stderr", text: string) {
    const target = output[stream];
    if (target.truncated || text.length === 0) return;
    const remaining = MAX_CAPTURED_OUTPUT_UNITS - target.text.length;
    const last = text.charCodeAt(remaining - 1);
    target.truncated = text.length > remaining;
    const splitSurrogate = target.truncated && last >= 0xd800 && last <= 0xdbff;
    target.text += text.slice(0, remaining - Number(splitSurrogate));
  }

  function flushPending(stream: "stdout" | "stderr") {
    appendText(stream, output[stream].decoder.decode());
  }

  return {
    append(stream, chunk) {
      if (typeof chunk === "string") {
        flushPending(stream);
        appendText(stream, chunk);
        return;
      }
      appendText(stream, output[stream].decoder.decode(chunk, { stream: true }));
    },
    finish() {
      flushPending("stdout");
      flushPending("stderr");
      return {
        stdout: output.stdout.text,
        stderr: output.stderr.text,
        truncated: { stdout: output.stdout.truncated, stderr: output.stderr.truncated },
      };
    },
  };
}

function parseOutput(record: Record<string, unknown>, path: string) {
  const stdoutField = fieldAt(record, "stdout", path);
  if (!stdoutField.ok) return stdoutField;
  const stdout = stringAt(stdoutField.value, child(path, "stdout"), false, MAX_CAPTURED_OUTPUT_UNITS);
  if (!stdout.ok) return stdout;
  const stderrField = fieldAt(record, "stderr", path);
  if (!stderrField.ok) return stderrField;
  const stderr = stringAt(stderrField.value, child(path, "stderr"), false, MAX_CAPTURED_OUTPUT_UNITS);
  if (!stderr.ok) return stderr;
  const truncatedField = fieldAt(record, "truncated", path);
  if (!truncatedField.ok) return truncatedField;
  const truncatedPath = child(path, "truncated");
  const truncated = recordAt(truncatedField.value, truncatedPath);
  if (!truncated.ok) return truncated;
  const unexpectedTruncated = onlyFields(truncated.value, ["stdout", "stderr"], truncatedPath);
  if (unexpectedTruncated) return unexpectedTruncated;
  const stdoutFlagField = fieldAt(truncated.value, "stdout", truncatedPath);
  if (!stdoutFlagField.ok) return stdoutFlagField;
  const stdoutFlag = booleanAt(stdoutFlagField.value, child(truncatedPath, "stdout"));
  if (!stdoutFlag.ok) return stdoutFlag;
  const stderrFlagField = fieldAt(truncated.value, "stderr", truncatedPath);
  if (!stderrFlagField.ok) return stderrFlagField;
  const stderrFlag = booleanAt(stderrFlagField.value, child(truncatedPath, "stderr"));
  if (!stderrFlag.ok) return stderrFlag;
  const receiptField = fieldAt(record, "receipt", path);
  if (!receiptField.ok) return receiptField;
  const receipt = parseReceiptAt(receiptField.value, child(path, "receipt"));
  if (!receipt.ok) return receipt;
  return ok({
    stdout: stdout.value,
    stderr: stderr.value,
    truncated: { stdout: stdoutFlag.value, stderr: stderrFlag.value },
    receipt: receipt.value,
  });
}

function parseReceiptAt(value: unknown, path: string): ParseResult<Receipt> {
  return parseReceiptData(value, path);
}

export function parseJobOutcome(value: unknown): ParseResult<JobOutcome> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const statusField = fieldAt(record.value, "status", path);
  if (!statusField.ok) return statusField;
  const status = literalAt(
    statusField.value,
    ["done", "killed", "refused", "lost", "unknown"] as const,
    child(path, "status"),
  );
  if (!status.ok) return status;

  if (status.value === "done" || status.value === "killed") {
    const unexpected = onlyFields(
      record.value,
      status.value === "done"
        ? ["status", "exitCode", "stdout", "stderr", "truncated", "receipt"]
        : ["status", "signal", "stdout", "stderr", "truncated", "receipt"],
      path,
    );
    if (unexpected) return unexpected;
    if (status.value === "done") {
      const exitCodeField = fieldAt(record.value, "exitCode", path);
      if (!exitCodeField.ok) return exitCodeField;
      const exitCode = numberAt(exitCodeField.value, child(path, "exitCode"), { integer: true, minimum: 0, maximum: 255 });
      if (!exitCode.ok) return exitCode;
      const output = parseOutput(record.value, path);
      if (!output.ok) return output;
      return ok({ status: status.value, exitCode: exitCode.value, ...output.value });
    }
    const signalField = fieldAt(record.value, "signal", path);
    if (!signalField.ok) return signalField;
    const signal = stringAt(signalField.value, child(path, "signal"), true);
    if (!signal.ok) return signal;
    const output = parseOutput(record.value, path);
    if (!output.ok) return output;
    return ok({ status: status.value, signal: signal.value, ...output.value });
  }

  if (status.value === "refused") {
    const unexpected = onlyFields(record.value, ["status", "reason"], path);
    if (unexpected) return unexpected;
    const reasonField = fieldAt(record.value, "reason", path);
    if (!reasonField.ok) return reasonField;
    const reasonPath = child(path, "reason");
    const reason = parseRefusal(reasonField.value, reasonPath);
    if (!reason.ok) return reason;
    return ok({ status: status.value, reason: reason.value });
  }

  const unexpected = onlyFields(record.value, ["status", "provider", "reason"], path);
  if (unexpected) return unexpected;
  let provider;
  if (Object.hasOwn(record.value, "provider")) {
    const parsed = providerIdAt(record.value.provider, child(path, "provider"));
    if (!parsed.ok) return parsed;
    provider = parsed.value;
  }
  if (status.value === "lost" && provider === undefined) {
    return fail(child(path, "provider"), "missing-field", "Field is required.");
  }
  const reasonField = fieldAt(record.value, "reason", path);
  if (!reasonField.ok) return reasonField;
  const reason = stringAt(reasonField.value, child(path, "reason"), true);
  if (!reason.ok) return reason;
  if (status.value === "lost") {
    return ok({ status: status.value, provider: provider!, reason: reason.value });
  }
  return ok({ status: status.value, reason: reason.value, ...(provider === undefined ? {} : { provider }) });
}

export const parseJobJson = jsonParser(parseJob);
export const parseFleetJobJson = jsonParser((value): ParseResult<GuestJob> => {
  const record = recordAt(value, "$");
  if (!record.ok) return record;
  const parsed = parseJob({ isolation: "guest", where: { kind: "any" }, ...record.value });
  if (!parsed.ok) return parsed;
  if (parsed.value.isolation !== "guest" || parsed.value.where.kind === "here") {
    return fail("$", "invalid-value", "A fleet job needs guest isolation and fleet placement.");
  }
  return ok(parsed.value);
});
export const parseReceiptJson = jsonParser(parseReceipt);
export const parseJobOutcomeJson = jsonParser(parseJobOutcome);
export const parseJobEventJson = jsonParser(parseJobEvent);
