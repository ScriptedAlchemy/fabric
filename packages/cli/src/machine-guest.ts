import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { text } from "node:stream/consumers";
import { encodeThrown, replyEnd, replyLimit, replyStart, requireJson } from "./machine-wire.ts";
import type { Reply } from "./machine-wire.ts";

interface Call { nonce: string; name: string; args: unknown[] }
type Load = () => Promise<Record<string, unknown>>;

function encode(reply: Reply) {
  const encoded = JSON.stringify(reply);
  if (Buffer.byteLength(encoded) <= replyLimit) return encoded;
  const what = reply.type === "return" ? "The function's result" : "The function's error";
  return JSON.stringify({ type: "throw", thrown: encodeThrown(new RangeError(`${what} is larger than ${replyLimit} bytes.`)) } satisfies Reply);
}

/** Run the function in a process of its own, so that neither its output nor its exit can be taken for the reply. */
async function callFunction(load: Load) {
  const [{ name, args }] = await once(process, "message") as [Call];
  let reply: Reply;
  try {
    const run = (await load())[name];
    if (typeof run !== "function") throw new TypeError(`The machine's module exports no function named ${name}.`);
    const value: unknown = await run(...args);
    if (value !== undefined) requireJson(value, `The result of ${name}`);
    reply = { type: "return", ...(value !== undefined && { value }) };
  } catch (error) {
    reply = { type: "throw", thrown: encodeThrown(error) };
  }
  // Exiting drops what a pipe has not taken yet.
  for (const output of [process.stdout, process.stderr]) await new Promise<void>(resolve => { output.write("", () => resolve()); });
  process.send!(encode(reply), () => process.exit());
}

async function serveCall(bundle: string) {
  const call = JSON.parse(await text(process.stdin)) as Call;
  const child = spawn(process.execPath, [bundle, "function"], { stdio: ["ignore", "pipe", "pipe", "ipc"], detached: true });
  child.stdout!.pipe(process.stdout, { end: false });
  child.stderr!.pipe(process.stderr, { end: false });
  let reply: string | undefined;
  child.on("message", message => { reply = message as string; });
  // Processes the function left behind would hold its output open.
  child.once("exit", () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* It left none. */ } });
  child.send(call);
  const [code, signal] = await once(child, "close") as [number | null, NodeJS.Signals | null];
  if (reply !== undefined) {
    process.stdout.write(replyStart(call.nonce) + reply + replyEnd);
    process.exitCode = reply.startsWith('{"type":"return"') ? 0 : 1;
    return;
  }
  console.error(`${call.name} ended with ${signal ?? `status ${code}`} before it returned.`);
  process.exitCode = signal ? 128 + constants.signals[signal] : code || 1;
}

/** `bundle` is the file that holds this code and the module. */
export async function serve(load: Load, bundle: string) {
  await (process.argv[2] === "function" ? callFunction(load) : serveCall(bundle));
}
