import { jobRootAt } from "./guest-root.ts";
import { jobTransfersAt } from "./transfer.ts";
import { absolutePathAt, exportNameAt, exportSnapshotAt, guestArchitectureAt, guestPlatform, jobIdAt, jobInputNameAt, parseGuestPlatform, providerIdAt, sha256At,
  workspaceNameAt, workspacePathAt } from "./identifiers.ts";
import {
  arrayAt,
  booleanAt,
  checkJsonData,
  child,
  dictionary,
  fail,
  fieldAt,
  requiredAt,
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
  GuestFilesystemPayload,
  GuestJob,
  GuestJobInit,
  GuestReceipt,
  Job,
  JobInput,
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
const guestNetworks = ["isolated", "direct"] as const;
const commonJobFields = ["command", "args", "env", "input", "cpus", "timeoutMs"] as const;
const guestJobFields = [
  ...commonJobFields,
  "isolation",
  "where",
  "backend",
  "network",
  "memoryMiB",
  "cwd",
  "user",
  "mounts",
  "workspaceChanges",
  "workspaceEdits",
  "workspaceOverlay",
  "machineStore",
  "root",
  "architecture",
  "standing",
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
  const kind = requiredAt(record.value, "kind", path, (item, at) => literalAt(item, backendKinds, at));
  if (!kind.ok) return kind;

  if (kind.value === "native-vm") {
    const unexpected = onlyFields(record.value, ["kind", "cost", "hypervisor", "nativeLinuxImage"], path);
    if (unexpected) return unexpected;
    const hypervisor = requiredAt(record.value, "hypervisor", path, (item, at) => literalAt(item, ["vz", "kvm"] as const, at));
    if (!hypervisor.ok) return hypervisor;
    const nativeLinuxImage = requiredAt(record.value, "nativeLinuxImage", path, sha256At);
    if (!nativeLinuxImage.ok) return nativeLinuxImage;
    const cost = requiredAt(record.value, "cost", path, (item, at) => literalAt(item, ["native"] as const, at));
    if (!cost.ok) return cost;
    return ok({ kind: kind.value, cost: cost.value, hypervisor: hypervisor.value, nativeLinuxImage: nativeLinuxImage.value });
  }

  if (kind.value === "wasm") {
    const unexpected = onlyFields(record.value, ["kind", "cost", "wasmKernel", "jit"], path);
    if (unexpected) return unexpected;
    const wasmKernel = requiredAt(record.value, "wasmKernel", path, sha256At);
    if (!wasmKernel.ok) return wasmKernel;
    const jit = requiredAt(record.value, "jit", path, booleanAt);
    if (!jit.ok) return jit;
    const cost = requiredAt(record.value, "cost", path, (item, at) => literalAt(item, ["emulated"] as const, at));
    if (!cost.ok) return cost;
    return ok({ kind: kind.value, cost: cost.value, wasmKernel: wasmKernel.value, jit: jit.value });
  }

  const unexpected = onlyFields(record.value, ["kind", "cost", "user"], path);
  if (unexpected) return unexpected;
  const user = requiredAt(record.value, "user", path, (item, at) => stringAt(item, at, true));
  if (!user.ok) return user;
  const cost = requiredAt(record.value, "cost", path, (item, at) => literalAt(item, ["host-user"] as const, at));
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
  const exportName = requiredAt(record.value, "export", path, exportNameAt);
  if (!exportName.ok) return exportName;
  const at = requiredAt(record.value, "at", path, absolutePathAt);
  if (!at.ok) return at;
  const normalized = `/${at.value.split("/").filter(Boolean).join("/")}`;
  if (normalized === "/" || normalized.includes(",")) {
    return fail(child(path, "at"), "invalid-value", "Expected a non-root mount destination without a comma.");
  }
  const mode = requiredAt(record.value, "mode", path, (item, at) => literalAt(item, ["ro", "rw"] as const, at));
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

/** Where a guest finds its job's named inputs, one file for each name. */
export const jobInputsAt = "/fabric/inputs";
/** Where a native guest that asks for it finds its provider's machine store. */
export const machineStoreAt = "/fabric/machine" as const;
export const jobInputPath = (name: string) => `${jobInputsAt}/${name}`;
/** A job that needs more files than this mounts a directory export instead. */
export const maxJobInputs = 256;

function jobInputsListAt(value: unknown, path: string): ParseResult<JobInput[]> {
  const inputs = arrayAt(value, path);
  if (!inputs.ok) return inputs;
  if (inputs.value.length < 1 || inputs.value.length > maxJobInputs) {
    return fail(path, "invalid-value", `Expected 1 to ${maxJobInputs} inputs.`);
  }
  const parsed: JobInput[] = [];
  // Compared without case, because a case-insensitive filesystem would stage two such names as one file.
  const names = new Set<string>();
  for (const [index, input] of inputs.value.entries()) {
    const at = child(path, index);
    const record = recordAt(input, at);
    if (!record.ok) return record;
    const unexpected = onlyFields(record.value, ["name", "bytes", "sha256"], at);
    if (unexpected) return unexpected;
    const name = requiredAt(record.value, "name", at, jobInputNameAt);
    if (!name.ok) return name;
    if (names.has(name.value.toLowerCase())) return fail(child(at, "name"), "invalid-value", "Input names must be unique ignoring case.");
    names.add(name.value.toLowerCase());
    const bytes = requiredAt(record.value, "bytes", at, (item, where) => numberAt(item, where, { integer: true, minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
    if (!bytes.ok) return bytes;
    const sha256 = requiredAt(record.value, "sha256", at, sha256At);
    if (!sha256.ok) return sha256;
    parsed.push({ name: name.value, bytes: bytes.value, sha256: sha256.value });
  }
  return ok(parsed);
}

export function parseJobInputs(value: unknown): ParseResult<JobInput[]> {
  const data = checkJsonData(value);
  return data.ok ? jobInputsListAt(data.value, "$") : data;
}

function filesystemAt(value: unknown, path: string): ParseResult<GuestFilesystemPayload> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const unexpected = onlyFields(record.value, ["readBytes", "writeBytes"], path);
  if (unexpected) return unexpected;
  const readBytes = requiredAt(record.value, "readBytes", path, (item, at) =>
    numberAt(item, at, { integer: true, minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
  if (!readBytes.ok) return readBytes;
  const writeBytes = requiredAt(record.value, "writeBytes", path, (item, at) =>
    numberAt(item, at, { integer: true, minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
  if (!writeBytes.ok) return writeBytes;
  return ok({ readBytes: readBytes.value, writeBytes: writeBytes.value });
}

function binaryInputAt(value: unknown, path: string): ParseResult<BinaryInput> {
  const binary = recordAt(value, path);
  if (!binary.ok) return binary;
  const unexpected = onlyFields(binary.value, ["base64"], path);
  if (unexpected) return unexpected;
  const base64 = requiredAt(binary.value, "base64", path, stringAt);
  if (!base64.ok) return base64;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64.value)) {
    return fail(child(path, "base64"), "invalid-value", "Expected padded base64 text.");
  }
  return ok({ base64: base64.value });
}

function parseJobCommon(record: Record<string, unknown>, path: string): ParseResult<Mutable<JobCommon>> {
  const command = requiredAt(record, "command", path, (item, at) => textWithoutNulAt(item, at, true));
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
  const wherePath = child(path, "where");
  const whereRecord = requiredAt(record, "where", path, recordAt);
  if (!whereRecord.ok) return whereRecord;
  const kind = requiredAt(whereRecord.value, "kind", wherePath, (item, at) => literalAt(item, ["here", "any", "provider"] as const, at));
  if (!kind.ok) return kind;

  let where: GuestJob["where"];
  if (kind.value === "provider") {
    const unexpectedWhere = onlyFields(whereRecord.value, ["kind", "id"], wherePath);
    if (unexpectedWhere) return unexpectedWhere;
    const id = requiredAt(whereRecord.value, "id", wherePath, providerIdAt);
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
  if (Object.hasOwn(record, "network")) {
    const network = literalAt(record.network, guestNetworks, child(path, "network"));
    if (!network.ok) return network;
    job.network = network.value;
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
    const root = jobRootAt(record.root, rootPath);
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
  if (Object.hasOwn(record, "workspaceOverlay")) {
    const lower = job.mounts?.length === 1 ? job.mounts[0] : undefined;
    if (record.workspaceOverlay !== true || !(job.root || job.architecture || job.backend === "native-vm") || job.workspaceChanges ||
        lower?.at !== "/workspace" || lower.mode !== "ro" || lower.snapshot !== undefined) {
      return fail(child(path, "workspaceOverlay"), "invalid-value",
        "A workspace overlay is true on a native-vm job with one live read-only /workspace mount and no workspace changes.");
    }
    job.workspaceOverlay = true;
  }
  if (Object.hasOwn(record, "standing")) {
    if (typeof record.standing !== "string" || !record.standing || record.standing.length > 256 || !job.root || job.workspaceChanges || job.workspaceOverlay || job.mounts?.some(mount => mount.mode === "rw")) {
      return fail(child(path, "standing"), "invalid-value",
        "A standing guest takes jobs that name a project and have a fleet root and read-only mounts, without workspace changes or an overlay.");
    }
    job.standing = record.standing;
  }
  if (Object.hasOwn(record, "machineStore")) {
    if (record.machineStore !== true || !(job.root || job.architecture || job.backend === "native-vm")) {
      return fail(child(path, "machineStore"), "invalid-value", "The machine store is true on a native-vm job.");
    }
    if (job.standing !== undefined) {
      return fail(child(path, "machineStore"), "invalid-value", "A standing job cannot mount the machine store.");
    }
    job.machineStore = true;
  }
  return ok(job);
}

export function parseJob(value: unknown): ParseResult<Job> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const isolation = requiredAt(record.value, "isolation", path, (item, at) => literalAt(item, ["guest", "process"] as const, at));
  if (!isolation.ok) return isolation;
  if (isolation.value === "guest") return parseGuestJob(record.value, path);

  const unexpected = onlyFields(record.value, processJobFields, path);
  if (unexpected) return unexpected;
  const common = parseJobCommon(record.value, path);
  if (!common.ok) return common;
  const wherePath = child(path, "where");
  const whereRecord = requiredAt(record.value, "where", path, recordAt);
  if (!whereRecord.ok) return whereRecord;
  const unexpectedWhere = onlyFields(whereRecord.value, ["kind", "cwd"], wherePath);
  if (unexpectedWhere) return unexpectedWhere;
  const kind = requiredAt(whereRecord.value, "kind", wherePath, (item, at) => literalAt(item, ["workspace"] as const, at));
  if (!kind.ok) return kind;
  const cwd = requiredAt(whereRecord.value, "cwd", wherePath, workspacePathAt);
  if (!cwd.ok) return cwd;
  return ok({ ...common.value, isolation: "process", where: { kind: kind.value, cwd: cwd.value } });
}

function parseReceiptCommon(record: Record<string, unknown>, path: string) {
  const job = requiredAt(record, "job", path, jobIdAt);
  if (!job.ok) return job;

  const providerPath = child(path, "provider");
  const providerRecord = requiredAt(record, "provider", path, recordAt);
  if (!providerRecord.ok) return providerRecord;
  const unexpectedProvider = onlyFields(providerRecord.value, ["id", "name"], providerPath);
  if (unexpectedProvider) return unexpectedProvider;
  const id = requiredAt(providerRecord.value, "id", providerPath, providerIdAt);
  if (!id.ok) return id;
  const name = requiredAt(providerRecord.value, "name", providerPath, (item, at) => stringAt(item, at, true));
  if (!name.ok) return name;

  const timingsPath = child(path, "timings");
  const timingsRecord = requiredAt(record, "timings", path, recordAt);
  if (!timingsRecord.ok) return timingsRecord;
  const unexpectedTimings = onlyFields(timingsRecord.value, ["queuedMs", "bootMs", "execMs", "stopMs", "startupMs"], timingsPath);
  if (unexpectedTimings) return unexpectedTimings;
  const timingValues: Record<string, number> = {};
  for (const key of ["queuedMs", "bootMs", "execMs", "stopMs"] as const) {
    const timing = requiredAt(timingsRecord.value, key, timingsPath, (item, at) => numberAt(item, at, { minimum: 0 }));
    if (!timing.ok) return timing;
    timingValues[key] = timing.value;
  }

  const startup = Object.hasOwn(timingsRecord.value, "startupMs")
    ? numberAt(timingsRecord.value.startupMs, child(timingsPath, "startupMs"), { minimum: 0 })
    : ok(undefined);
  if (!startup.ok) return startup;

  const decidedPath = child(path, "decided");
  const decidedRecord = requiredAt(record, "decided", path, recordAt);
  if (!decidedRecord.ok) return decidedRecord;
  const unexpectedDecisions = onlyFields(decidedRecord.value, ["provider", "backend"], decidedPath);
  if (unexpectedDecisions) return unexpectedDecisions;
  const providerDecision = requiredAt(decidedRecord.value, "provider", decidedPath, (item, at) => literalAt(item, ["pinned", "workspace-owner", "first-fit"] as const, at));
  if (!providerDecision.ok) return providerDecision;
  const backendDecision = requiredAt(decidedRecord.value, "backend", decidedPath, (item, at) => literalAt(item, ["pinned", "provider-rule"] as const, at));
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
      const count = requiredAt(undeliveredRecord.value, key, undeliveredPath, (item, at) => numberAt(item, at, { integer: true, minimum: 0 }));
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
  const kind = requiredAt(record.value, "kind", path, (item, at) => literalAt(item, ["guest", "process"] as const, at));
  if (!kind.ok) return kind;
  const commonFields = ["kind", "job", "provider", "backend", "timings", "decided", "transfers", "undelivered"] as const;
  const unexpected = onlyFields(
    record.value,
    kind.value === "guest" ? [...commonFields, "commandNotFound", "network", "placement", "fallback", "root", "mounts", "inputs", "filesystem"] : [...commonFields, "cwd"],
    path,
  );
  if (unexpected) return unexpected;
  const common = parseReceiptCommon(record.value, path);
  if (!common.ok) return common;
  const transfers = requiredAt(record.value, "transfers", path, (item, at) => jobTransfersAt(item, at, kind.value === "process"));
  if (!transfers.ok) return transfers;
  const backend = requiredAt(record.value, "backend", path, parseBackendAt);
  if (!backend.ok) return backend;

  if (kind.value === "guest") {
    if (backend.value.kind === "process") {
      return fail(child(path, "backend.kind"), "invalid-value", "A guest receipt requires a guest backend.");
    }
    const network = Object.hasOwn(record.value, "network")
      ? literalAt(record.value.network, guestNetworks, child(path, "network")) : ok(undefined);
    if (!network.ok) return network;
    const commandNotFound = record.value.commandNotFound;
    if (Object.hasOwn(record.value, "commandNotFound") && (commandNotFound !== true || backend.value.kind !== "native-vm")) {
      return fail(child(path, "commandNotFound"), "invalid-value", "Only a native launch may report a missing executable.");
    }
    const placementPath = child(path, "placement");
    const placementRecord = requiredAt(record.value, "placement", path, recordAt);
    if (!placementRecord.ok) return placementRecord;
    const unexpectedPlacement = onlyFields(placementRecord.value, ["onlineCpus", "cpuList", "memoryMiB"], placementPath);
    if (unexpectedPlacement) return unexpectedPlacement;
    const onlineCpus = requiredAt(placementRecord.value, "onlineCpus", placementPath, (item, at) => numberAt(item, at, { integer: true, minimum: 1 }));
    if (!onlineCpus.ok) return onlineCpus;
    const cpuList = requiredAt(placementRecord.value, "cpuList", placementPath, (item, at) => stringAt(item, at, true));
    if (!cpuList.ok) return cpuList;
    const memoryMiB = requiredAt(placementRecord.value, "memoryMiB", placementPath, (item, at) => numberAt(item, at, { integer: true, minimum: 1 }));
    if (!memoryMiB.ok) return memoryMiB;
    let fallback: GuestReceipt["fallback"];
    if (Object.hasOwn(record.value, "fallback")) {
      const fallbackPath = child(path, "fallback");
      if (backend.value.kind !== "wasm") return fail(fallbackPath, "invalid-value", "Only a Wasm guest receipt records a native-vm fallback.");
      const fallbackRecord = recordAt(record.value.fallback, fallbackPath);
      if (!fallbackRecord.ok) return fallbackRecord;
      const unexpectedFallback = onlyFields(fallbackRecord.value, ["from", "why"], fallbackPath);
      if (unexpectedFallback) return unexpectedFallback;
      const from = requiredAt(fallbackRecord.value, "from", fallbackPath, (item, at) => literalAt(item, ["native-vm"] as const, at));
      if (!from.ok) return from;
      const why = requiredAt(fallbackRecord.value, "why", fallbackPath, (item, at) => stringAt(item, at, true));
      if (!why.ok) return why;
      fallback = { from: from.value, why: why.value };
    }
    let root: GuestReceipt["root"];
    if (Object.hasOwn(record.value, "root")) {
      const rootPath = child(path, "root");
      if (backend.value.kind !== "native-vm") return fail(rootPath, "invalid-value", "Only a native-vm guest receipt records a root.");
      const rootRecord = recordAt(record.value.root, rootPath);
      if (!rootRecord.ok) return rootRecord;
      const cache = requiredAt(rootRecord.value, "cache", rootPath, (item, at) => literalAt(item, ["hit", "miss"] as const, at));
      if (!cache.ok) return cache;
      const unexpectedRoot = onlyFields(rootRecord.value, cache.value === "miss" ? ["sha256", "cache", "buildMs", "image"] : ["sha256", "cache", "image"], rootPath);
      if (unexpectedRoot) return unexpectedRoot;
      const digest = requiredAt(rootRecord.value, "sha256", rootPath, sha256At);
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
        const buildMs = requiredAt(rootRecord.value, "buildMs", rootPath, (item, at) => numberAt(item, at, { minimum: 0 }));
        if (!buildMs.ok) return buildMs;
        root = { sha256: digest.value, cache: "miss", buildMs: buildMs.value, ...(image && { image }) };
      } else root = { sha256: digest.value, cache: "hit", ...(image && { image }) };
    }
    const mounts = Object.hasOwn(record.value, "mounts") ? mountsAt(record.value.mounts, child(path, "mounts")) : ok(undefined);
    if (!mounts.ok) return mounts;
    const inputs = Object.hasOwn(record.value, "inputs") ? jobInputsListAt(record.value.inputs, child(path, "inputs")) : ok(undefined);
    if (!inputs.ok) return inputs;
    const filesystem = Object.hasOwn(record.value, "filesystem")
      ? filesystemAt(record.value.filesystem, child(path, "filesystem")) : ok(undefined);
    if (!filesystem.ok) return filesystem;
    const receipt: GuestReceipt = {
      ...common.value,
      transfers: transfers.value,
      kind: "guest",
      ...(commandNotFound === true && { commandNotFound }),
      backend: backend.value,
      ...(network.value !== undefined && { network: network.value }),
      placement: { onlineCpus: onlineCpus.value, cpuList: cpuList.value, memoryMiB: memoryMiB.value },
      ...(fallback && { fallback }),
      ...(root && { root }),
      ...(mounts.value && { mounts: mounts.value }),
      ...(inputs.value && { inputs: inputs.value }),
      ...(filesystem.value && { filesystem: filesystem.value }),
    };
    return ok(receipt);
  }

  if (backend.value.kind !== "process") {
    return fail(child(path, "backend.kind"), "invalid-value", "A process receipt requires the process backend.");
  }
  const cwd = requiredAt(record.value, "cwd", path, workspacePathAt);
  if (!cwd.ok) return cwd;
  const receipt: ProcessReceipt = { ...common.value, transfers: transfers.value, kind: "process", backend: backend.value, cwd: cwd.value };
  return ok(receipt);
}

function parseRefusal(value: unknown, path: string): ParseResult<Refusal> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const kind = requiredAt(record.value, "kind", path, (item, at) => literalAt(item, ["no-fit", "no-owner", "backend-unavailable", "mount-denied", "ambiguous-owner", "owner-unavailable", "provider-mismatch"] as const, at));
  if (!kind.ok) return kind;

  if (kind.value === "no-fit") {
    const unexpected = onlyFields(record.value, ["kind", "providers"], path);
    if (unexpected) return unexpected;
    const providers = requiredAt(record.value, "providers", path, arrayAt);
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
        const text = requiredAt(item.value, key, providerPath, (item, at) => stringAt(item, at, true));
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
    const cwd = requiredAt(record.value, "cwd", path, absolutePathAt);
    if (!cwd.ok) return cwd;
    const workspaces = requiredAt(record.value, "workspaces", path, arrayAt);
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
    const backend = requiredAt(record.value, "backend", path, (item, at) => literalAt(item, backendKinds, at));
    if (!backend.ok) return backend;
    const why = requiredAt(record.value, "why", path, (item, at) => stringAt(item, at, true));
    if (!why.ok) return why;
    const fix = optionalStringField(record.value, "fix", path);
    if (!fix.ok) return fix;
    return ok({ kind: kind.value, backend: backend.value, why: why.value, ...(fix.value === undefined ? {} : { fix: fix.value }) });
  }

  if (kind.value === "ambiguous-owner") {
    const unexpected = onlyFields(record.value, ["kind", "workspace", "providers"], path);
    if (unexpected) return unexpected;
    const workspace = requiredAt(record.value, "workspace", path, workspaceNameAt);
    if (!workspace.ok) return workspace;
    const providers = requiredAt(record.value, "providers", path, arrayAt);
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
    const workspace = requiredAt(record.value, "workspace", path, workspaceNameAt);
    if (!workspace.ok) return workspace;
    const provider = requiredAt(record.value, "provider", path, providerIdAt);
    if (!provider.ok) return provider;
    const state = requiredAt(record.value, "state", path, (item, at) => literalAt(item, ["unreachable"] as const, at));
    if (!state.ok) return state;
    const why = requiredAt(record.value, "why", path, (item, at) => stringAt(item, at, true));
    if (!why.ok) return why;
    return ok({ kind: kind.value, workspace: workspace.value, provider: provider.value, state: state.value, why: why.value });
  }

  if (kind.value === "provider-mismatch") {
    const unexpected = onlyFields(record.value, ["kind", "pinned", "requested"], path);
    if (unexpected) return unexpected;
    const pinned = requiredAt(record.value, "pinned", path, providerIdAt);
    if (!pinned.ok) return pinned;
    const requested = requiredAt(record.value, "requested", path, providerIdAt);
    if (!requested.ok) return requested;
    if (pinned.value === requested.value) {
      return fail(child(path, "requested"), "invalid-value", "A provider mismatch needs two different providers.");
    }
    return ok({ kind: kind.value, pinned: pinned.value, requested: requested.value });
  }

  const unexpected = onlyFields(record.value, ["kind", "export", "why"], path);
  if (unexpected) return unexpected;
  const exportName = requiredAt(record.value, "export", path, exportNameAt);
  if (!exportName.ok) return exportName;
  const why = requiredAt(record.value, "why", path, (item, at) => stringAt(item, at, true));
  if (!why.ok) return why;
  return ok({ kind: kind.value, export: exportName.value, why: why.value });
}

export function parseJobEvent(value: unknown): ParseResult<JobStatusEvent> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const type = requiredAt(record.value, "type", path, (item, at) => literalAt(item, ["accepted", "booted", "stopped"] as const, at));
  if (!type.ok) return type;

  if (type.value === "accepted") {
    const unexpected = onlyFields(record.value, ["type", "job", "provider"], path);
    if (unexpected) return unexpected;
    const job = requiredAt(record.value, "job", path, jobIdAt);
    if (!job.ok) return job;
    const provider = requiredAt(record.value, "provider", path, providerIdAt);
    if (!provider.ok) return provider;
    return ok({ type: type.value, job: job.value, provider: provider.value });
  }

  if (type.value === "booted") {
    const unexpected = onlyFields(record.value, ["type", "backend"], path);
    if (unexpected) return unexpected;
    const backend = requiredAt(record.value, "backend", path, parseBackendAt);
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
      if (output[stream].truncated) return;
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
  const stdout = requiredAt(record, "stdout", path, (item, at) => stringAt(item, at, false, MAX_CAPTURED_OUTPUT_UNITS));
  if (!stdout.ok) return stdout;
  const stderr = requiredAt(record, "stderr", path, (item, at) => stringAt(item, at, false, MAX_CAPTURED_OUTPUT_UNITS));
  if (!stderr.ok) return stderr;
  const truncatedPath = child(path, "truncated");
  const truncated = requiredAt(record, "truncated", path, recordAt);
  if (!truncated.ok) return truncated;
  const unexpectedTruncated = onlyFields(truncated.value, ["stdout", "stderr"], truncatedPath);
  if (unexpectedTruncated) return unexpectedTruncated;
  const stdoutFlag = requiredAt(truncated.value, "stdout", truncatedPath, booleanAt);
  if (!stdoutFlag.ok) return stdoutFlag;
  const stderrFlag = requiredAt(truncated.value, "stderr", truncatedPath, booleanAt);
  if (!stderrFlag.ok) return stderrFlag;
  const receipt = requiredAt(record, "receipt", path, parseReceiptData);
  if (!receipt.ok) return receipt;
  return ok({
    stdout: stdout.value,
    stderr: stderr.value,
    truncated: { stdout: stdoutFlag.value, stderr: stderrFlag.value },
    receipt: receipt.value,
  });
}

export function parseJobOutcome(value: unknown): ParseResult<JobOutcome> {
  const path = "$";
  const data = checkJsonData(value);
  if (!data.ok) return data;
  const record = recordAt(data.value, path);
  if (!record.ok) return record;
  const status = requiredAt(record.value, "status", path, (item, at) => literalAt(item, ["done", "killed", "refused", "lost", "unknown"] as const, at));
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
      const exitCode = requiredAt(record.value, "exitCode", path, (item, at) => numberAt(item, at, { integer: true, minimum: 0, maximum: 255 }));
      if (!exitCode.ok) return exitCode;
      const output = parseOutput(record.value, path);
      if (!output.ok) return output;
      return ok({ status: status.value, exitCode: exitCode.value, ...output.value });
    }
    const signal = requiredAt(record.value, "signal", path, (item, at) => stringAt(item, at, true));
    if (!signal.ok) return signal;
    const output = parseOutput(record.value, path);
    if (!output.ok) return output;
    return ok({ status: status.value, signal: signal.value, ...output.value });
  }

  if (status.value === "refused") {
    const unexpected = onlyFields(record.value, ["status", "reason"], path);
    if (unexpected) return unexpected;
    const reason = requiredAt(record.value, "reason", path, parseRefusal);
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
  const reason = requiredAt(record.value, "reason", path, (item, at) => stringAt(item, at, true));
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
