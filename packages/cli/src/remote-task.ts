import { parseArtifactTask, parseWorkspaceName } from "@fabric/contract";
import type { ArtifactTask } from "@fabric/contract";
import { untilAbort } from "@fabric/client/abort";
import type { CapabilityAdvertisement, discoverCapabilities } from "./sdk-capabilities.ts";
import type { CommandIO } from "./sdk-process.ts";
import type { TraceObserver } from "./sdk-trace.ts";
import { requirements } from "./requirements.ts";
import { UsageError } from "./usage.ts";

export type RemoteTask = CapabilityAdvertisement & { readonly task: ArtifactTask };
export interface TaskCallOptions extends Omit<CommandIO, "stdin"> {
  from?: string;
  project?: string;
  workspace?: string;
  /** Receives a redacted timeline of this call: its pin, placement decision, job and outcome. */
  onTrace?: TraceObserver;
}

export type TaskArguments = readonly string[] | Readonly<Record<string, string | boolean | number>>;

export type BeforeDispatch = (plan: RemoteTask & {
  readonly resources: ArtifactTask;
  readonly command: readonly string[];
}) => void | Promise<void>;

export type BeforeTaskCall = (request: RemoteTask & {
  readonly args: TaskArguments;
  readonly project?: string;
  readonly workspace?: string;
}) => void | TaskArguments | Promise<void | TaskArguments>;

export function validateTask(task: ArtifactTask) {
  if (task.execution === "workspace") {
    if (!task.requires || task.files || task.memoryMiB) {
      throw new UsageError("Workspace tasks need host requirements and cannot request files or guest memory.");
    }
    if (!requirements(task.requires, true).cuda && task.image) throw new UsageError("A host image requires cuda.");
  } else if (task.requires) {
    if (task.execution === "span") throw new UsageError("Span tasks cannot set single-guest requirements.");
    const needs = requirements(task.requires);
    if (needs.backend === "wasm" && task.image) throw new UsageError("A guest image requires a native VM.");
  }
}

export function selectTask(tasks: readonly RemoteTask[], name: string) {
  const match = tasks.find(ad => ad.name === name);
  if (!match) throw new UsageError(`No approved provider advertises task ${name}. Check the release pin and fabric tasks.`);
  validateTask(match.task);
  return match;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new UsageError("Expected an array of command arguments.");
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.includes("\0")) throw new UsageError("Expected string arguments without NUL.");
    result.push(item);
  }
  return result;
}

export function taskArguments(spec: ArtifactTask["inputs"], value: unknown): TaskArguments {
  if (!spec) return strings(value);
  const inputs = new Map<string, unknown>();
  if (Array.isArray(value)) {
    const argv = strings(value);
    for (let i = 0; i < argv.length; i += 2) {
      const flag = argv[i]!;
      const name = flag.slice(2);
      const raw = argv[i + 1];
      if (!flag.startsWith("--") || !Object.hasOwn(spec, name)) throw new UsageError("Unknown task input. See fabric tasks.");
      if (inputs.has(name) || raw === undefined) throw new UsageError(`Supply --${name} exactly once with a value.`);
      let parsed: unknown = raw;
      if (spec[name] === "integer" && /^-?\d+$/.test(raw)) parsed = Number(raw);
      if (spec[name] === "boolean" && (raw === "true" || raw === "false")) parsed = raw === "true";
      inputs.set(name, parsed);
    }
  } else {
    if (!value || typeof value !== "object") throw new UsageError("Expected named task inputs.");
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(spec, key)) throw new UsageError("Unknown task input: " + key);
      inputs.set(key, item);
    }
  }
  const result: Record<string, string | boolean | number> = {};
  for (const [key, type] of Object.entries(spec)) {
    const item = inputs.get(key);
    if (type === "integer" && typeof item === "number" && Number.isSafeInteger(item) ||
        type === "boolean" && typeof item === "boolean" ||
        type === "string" && typeof item === "string" && !item.includes("\0")) result[key] = item;
    else throw new UsageError(`Expected --${key} with type ${type}.`);
  }
  return result;
}

function command(result: unknown, task: ArtifactTask) {
  if (Array.isArray(result)) return { argv: strings(result), resources: task };
  if (!result || typeof result !== "object" || !("command" in result)) throw new UsageError("run(args) must return a command array or { command, ...resources }.");
  const { command, ...extra } = result;
  if (Object.keys(extra).some(key => !["requires", "cpus", "memoryMiB"].includes(key))) {
    throw new UsageError("A task may add requirements, CPUs or memory only.");
  }
  const parsed = parseArtifactTask(extra);
  if (!parsed.ok) throw new UsageError(parsed.error.path + " " + parsed.error.message);
  const addition = parsed.value;
  if (task.execution === "workspace" && addition.requires) throw new UsageError("Declare host requirements in the task metadata.");
  if ((addition.cpus ?? Infinity) < (task.cpus ?? 1) || (addition.memoryMiB ?? Infinity) < (task.memoryMiB ?? 64)) {
    throw new UsageError("A task cannot reduce its declared resources.");
  }
  const resources = { ...task, ...addition, ...(addition.requires && { requires: [...new Set([...(task.requires ?? []), ...addition.requires])] }) };
  validateTask(resources);
  return { argv: strings(command), resources };
}

export async function taskCommand(capabilities: ReturnType<typeof discoverCapabilities>, name: string, args: TaskArguments,
  options: TaskCallOptions, signal: AbortSignal, beforeCall?: BeforeTaskCall, beforeDispatch?: BeforeDispatch,
  onPinned?: (match: RemoteTask) => void) {
  const snapshot = structuredClone(args);
  const match = selectTask(await capabilities.tasks(options.from, signal, name), name);
  onPinned?.(match);
  const { task } = match;
  if (task.execution === "workspace" ? !parseWorkspaceName(options.workspace).ok : options.workspace !== undefined) {
    throw new UsageError(task.execution === "workspace" ? "Give an approved --workspace NAME." : "Only host tasks accept --workspace.");
  }
  if (task.files === "project" ? !options.project : options.project !== undefined) {
    throw new UsageError(task.files ? "Pass --project DIR to share this directory read-write." : "This task does not request --project.");
  }
  let input = taskArguments(task.inputs, snapshot);
  if (beforeCall) {
    const request = { ...structuredClone(match), args: structuredClone(input), ...(options.project && { project: options.project }),
      ...(options.workspace && { workspace: options.workspace }) };
    const replacement = await untilAbort(async () => beforeCall(request), signal);
    if (replacement !== undefined) input = taskArguments(task.inputs, replacement);
  }
  const { module } = await capabilities.load<{ run?: (args: TaskArguments) => unknown }>(
    name, match.contractVersion, match.providerId, signal, match.artifactManifest);
  const run = module.run;
  if (typeof run !== "function") throw new UsageError(`${name} does not export run(args).`);
  const { argv, resources } = command(await untilAbort(async () => run(input), signal), task);
  if (!argv[0]) throw new UsageError(`${name}.run must return a nonempty command.`);
  if (beforeDispatch) {
    const plan = structuredClone({ ...match, command: argv, resources });
    await untilAbort(async () => beforeDispatch(plan), signal);
  }
  return { match, argv, resources };
}
