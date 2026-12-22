import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { encodeThrown, replyEnd, replyLimit, replyStart, requireJson } from "./machine-wire.ts";
import type { Reply } from "./machine-wire.ts";

interface Call { nonce: string; name: string; args: unknown[]; files: boolean }
/** The start command read the call from stdin, ahead of the bundle. */
declare global { var fabricCall: string }
type Load = () => Promise<Record<string, unknown>>;

function encode(reply: Reply) {
  const encoded = JSON.stringify(reply);
  if (Buffer.byteLength(encoded) <= replyLimit) return encoded;
  const what = `The function's ${{ return: "result", yield: "item", throw: "error" }[reply.type]}`;
  return JSON.stringify({ type: "throw", thrown: encodeThrown(new RangeError(`${what} is larger than ${replyLimit} bytes.`)) } satisfies Reply);
}

/** A job without `source` has none of the project's files, and what fails for that reason does not say so. */
function explainMissingFile(error: unknown) {
  if (!(error instanceof Error) || !/ENOENT|ERR_MODULE_NOT_FOUND|Cannot find module|No such file or directory/.test(error.message)) return;
  // A program that could not be started is missing from the image.
  if (String((error as NodeJS.ErrnoException).syscall).startsWith("spawn")) return;
  const hint = 'The job has none of your project\'s files. To copy them, give the call source: "."';
  if (error.stack) error.stack = error.stack.replace(error.message, `${error.message}\n${hint}`);
  error.message += `\n${hint}`;
}

/** Run the function in a process of its own, so that neither its output nor its exit can be taken for the reply. */
async function callFunction(load: Load) {
  const [{ name, args, files }] = await once(process, "message") as [Call];
  // Nothing hears the answer once the parent is gone.
  process.once("disconnect", () => { process.kill(-process.pid, "SIGKILL"); });
  let reply: Reply;
  try {
    const run = (await load())[name];
    if (typeof run !== "function") throw new TypeError(`The machine's module exports no function named ${name}.`);
    let value: unknown = await run(...args);
    if (typeof value === "object" && value !== null && Symbol.asyncIterator in value) {
      let index = 0;
      for await (const item of value as AsyncIterable<unknown>) {
        requireJson(item, `Item ${index++} of ${name}`);
        // The caller sets the pace: the next item waits until this one is on its way.
        const taken = once(process, "message");
        process.send!(encode({ type: "yield", value: item }));
        await taken;
      }
      value = undefined;
    }
    if (value !== undefined) requireJson(value, `The result of ${name}`);
    reply = { type: "return", ...(value !== undefined && { value }) };
  } catch (error) {
    if (!files) explainMissingFile(error);
    reply = { type: "throw", thrown: encodeThrown(error) };
  }
  // Exiting drops what a pipe has not taken yet.
  for (const output of [process.stdout, process.stderr]) await new Promise<void>(resolve => { output.write("", () => resolve()); });
  process.send!(encode(reply), () => process.exit());
}

async function serveCall(bundle: string) {
  const call = JSON.parse(globalThis.fabricCall) as Call;
  const child = spawn(process.execPath, [bundle, "function"], { stdio: ["ignore", "pipe", "pipe", "ipc"], detached: true });
  child.stdout!.pipe(process.stdout, { end: false });
  child.stderr!.pipe(process.stderr, { end: false });
  let reply: string | undefined;
  const answer = (text: string, written?: () => void) => process.stdout.write(replyStart(call.nonce) + text + replyEnd, written);
  child.on("message", message => {
    const text = message as string;
    if (text.startsWith('{"type":"yield"')) answer(text, () => { if (child.connected) child.send("next"); });
    else reply = text;
  });
  // Processes the function left behind would hold its output open.
  child.once("exit", () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* It left none. */ } });
  child.send(call);
  const [code, signal] = await once(child, "close") as [number | null, NodeJS.Signals | null];
  if (reply !== undefined) {
    answer(reply);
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
