import { addAbortListener } from "node:events";
import type { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { writeOutput } from "./output.ts";
import { createFabric } from "./sdk.ts";
import type { FabricClient } from "./sdk.ts";
import { UsageError } from "./usage.ts";

const textField = { type: "string" };
const list = { type: "array", items: textField };
const schema = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false });
const run = {
  name: "fabric_run", description: "Execute a Linux guest program with optional UTF-8 stdin in the configured project or named environment.",
  inputSchema: schema({ command: textField, args: list, stdin: textField }, ["command"]),
};
const jobs = {
  name: "fabric_jobs", description: "List retained jobs submitted by this session, including running or cancelled jobs.",
  inputSchema: schema({}, []),
};
const inspect = {
  name: "fabric_job", description: "Read state, placement and recent output for a job submitted by this session.",
  inputSchema: schema({ id: textField }, ["id"]),
};
const files = [
  { name: "fabric_read", description: "Read a UTF-8 file in the configured stopped environment.", inputSchema: schema({ path: textField }, ["path"]) },
  { name: "fabric_write", description: "Write UTF-8 text in the configured stopped environment.",
    inputSchema: schema({ path: textField, text: textField }, ["path", "text"]) },
];
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Id = string | number;
function validId(value: unknown): value is Id { return typeof value === "string" || Number.isSafeInteger(value); }
function stringArg(value: unknown, field: string) {
  if (typeof value !== "string" || !value.isWellFormed()) throw new TypeError(`Expected string argument ${field}.`);
  return value;
}

async function* messages(input: Readable) {
  const limit = 2 << 20;
  let size = 0, parts: Buffer[] = [];
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start);
      const part = bytes.subarray(start, end < 0 ? bytes.length : end);
      size += part.length;
      if (size > limit) throw new Error("Agent message exceeds 2 MiB.");
      parts.push(part);
      if (end < 0) break;
      if (size) yield Buffer.concat(parts, size).toString("utf8");
      parts = []; size = 0; start = end + 1;
    }
  }
  if (size) yield Buffer.concat(parts, size).toString("utf8");
}

export async function serveAgent(client: FabricClient, input: Readable, output: Writable, signal: AbortSignal, environment?: string) {
  const env = environment === undefined ? undefined : client.environments.get(environment);
  const tools = env ? [run, jobs, inspect, ...files] : [run, jobs, inspect];
  const owned = new Set<string>();
  const pending = new Map<Id, AbortController>();
  const work = new Set<Promise<void>>();
  const closed = new AbortController();
  const lifetime = AbortSignal.any([signal, closed.signal]);
  using abort = addAbortListener(lifetime, () => input.destroy());
  const disconnect = () => closed.abort(new Error("Agent connection closed."));
  output.once("close", disconnect);
  output.once("finish", disconnect);
  output.once("error", disconnect);
  let initialized = false;
  const write = (message: object) =>
    writeOutput(output, Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"), lifetime);
  async function tool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const descriptor = tools.find(tool => tool.name === name);
    if (!descriptor) throw new Error("Unknown tool.");
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(descriptor.inputSchema.properties, key)) throw new Error(`Unexpected argument ${key}.`);
    }
    if (name === run.name) {
      const file = stringArg(args.command, "command"), argv = args.args === undefined ? [] : args.args;
      if (!Array.isArray(argv) || !argv.every(item => typeof item === "string")) throw new Error("Expected a string array in args.");
      const job = (env ?? client).submit(file, argv, { signal, ...(args.stdin !== undefined && { stdin: stringArg(args.stdin, "stdin") }) });
      // A cancelled tool call may never return its response. Keep its job inspectable.
      job.id.then(id => owned.add(id), () => {});
      const result = await job.result;
      const cap = 64 * 1024;
      const diagnostics = Buffer.from(result.diagnostics);
      const reply = { id: result.id, exitCode: result.exitCode, signal: result.signal, stdout: result.stdout.subarray(0, cap).toString(),
        stderr: result.stderr.subarray(0, cap).toString(), diagnostic: diagnostics.subarray(0, cap).toString(),
        clipped: result.clipped.stdout || result.clipped.stderr || result.clipped.diagnostics ||
          result.stdout.length > cap || result.stderr.length > cap || diagnostics.length > cap };
      return { content: [{ type: "text", text: JSON.stringify(reply) }], isError: result.exitCode !== 0 };
    }
    if (name === jobs.name) {
      const rows = (await client.jobs()).filter(job => owned.has(job.id))
        .map(({ id, program, placement, state, exitCode }) => ({ id, program, placement, state, exitCode }));
      return { content: [{ type: "text", text: JSON.stringify(rows) }] };
    }
    if (name === inspect.name) {
      const id = stringArg(args.id, "id");
      if (!owned.has(id)) throw new Error("This agent session does not own that job.");
      const [job, bytes] = await Promise.all([client.inspect(id), client.logs(id)]);
      return { content: [{ type: "text", text: JSON.stringify({ job, log: bytes.subarray(-65536).toString(), clipped: bytes.length > 65536 || !!job.clipped }) }] };
    }
    if (env && name === "fabric_read") {
      const text = await env.files.readText(stringArg(args.path, "path"), { signal });
      return { content: [{ type: "text", text }] };
    }
    if (env && name === "fabric_write") {
      await env.files.write(stringArg(args.path, "path"), stringArg(args.text, "text"), { signal });
      return { content: [{ type: "text", text: "Written." }] };
    }
    throw new Error("Unknown tool.");
  }
  async function dispatch(raw: string) {
    let value: unknown;
    try { value = JSON.parse(raw); }
    catch { await write({ id: null, error: { code: -32700, message: "Invalid JSON." } }); return; }
    if (!object(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string") {
      await write({ id: null, error: { code: -32600, message: "Invalid request." } }); return;
    }
    const { id, method } = value;
    const params = object(value.params) ? value.params : {};
    if (id === undefined) {
      if (method === "notifications/cancelled" && validId(params.requestId)) pending.get(params.requestId)?.abort(new Error("Agent request cancelled."));
      return;
    }
    if (!validId(id)) { await write({ id: null, error: { code: -32600, message: "Invalid request ID." } }); return; }
    if (method === "initialize") {
      initialized = true;
      const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
      const protocolVersion = versions.find(version => version === params.protocolVersion) ?? versions[0];
      await write({ id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fabric", version: "1" } } });
      return;
    }
    if (!initialized) { await write({ id, error: { code: -32600, message: "Initialize the session first." } }); return; }
    if (method === "ping") { await write({ id, result: {} }); return; }
    if (method === "tools/list") { await write({ id, result: { tools } }); return; }
    if (method !== "tools/call") { await write({ id, error: { code: -32601, message: "Unknown method." } }); return; }
    if (pending.has(id) || pending.size >= 32) { await write({ id, error: { code: -32600, message: "Duplicate ID or too many pending calls." } }); return; }
    const stop = new AbortController();
    pending.set(id, stop);
    let result;
    try {
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!object(args)) throw new TypeError("Expected an object of tool arguments.");
      result = await tool(stringArg(params.name, "name"), args, AbortSignal.any([lifetime, stop.signal]));
    } catch (error) { result = { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }; }
    finally { pending.delete(id); }
    if (!lifetime.aborted && !stop.signal.aborted) await write({ id, result });
  }
  try {
    if (output.destroyed || output.writableEnded) return;
    for await (const message of messages(input)) {
      lifetime.throwIfAborted();
      const request = dispatch(message);
      work.add(request);
      request.then(() => work.delete(request), error => { work.delete(request); closed.abort(error); });
      if (work.size >= 64) await Promise.race(work);
    }
  } catch (error) {
    if (!closed.signal.aborted) throw error;
  } finally {
    disconnect();
    await Promise.allSettled([...work]);
    output.off("close", disconnect);
    output.off("finish", disconnect);
    output.off("error", disconnect);
  }
}

export async function agentCommand(args: string[], signal: AbortSignal) {
  const { values } = parseArgs({ args, options: { project: { type: "string" }, environment: { type: "string" } } });
  if (values.project !== undefined && values.environment !== undefined) throw new UsageError("Choose --project DIR or --environment NAME.");
  await using client = createFabric(values.project === undefined ? {} : { project: values.project });
  await serveAgent(client, process.stdin, process.stdout, signal, values.environment);
  return 0;
}
