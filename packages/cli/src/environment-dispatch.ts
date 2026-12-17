import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { addAbortListener } from "node:events";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { decodeJsonText, parseWorkspaceName } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";
import { mainModule } from "./build-dir.ts";
import { requirements } from "./requirements.ts";
import { UsageError } from "./usage.ts";

const RS = 0x1e, LF = 0x0a;
const requestLimit = 65536;
const chunkLimit = 65536 - 4;
const Stdout = 3, Stderr = 4, Exit = 5;
const messageLimit = 512;

type Request = { id: number; cancel: true } | { id: number; terms: string[]; argv: string[] };

export interface CudaGrant {
  workspace: string;
  image: string;
}

const immutableImage = /^(?:(?:[A-Za-z0-9]|\[[0-9A-Fa-f:]+\])[A-Za-z0-9._:/-]*@)?sha256:[a-f0-9]{64}$/;

export function parseCudaGrant(value: unknown): CudaGrant {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "image,workspace") {
    throw new UsageError("A CUDA grant needs a workspace and pinned image.");
  }
  const workspace = parseWorkspaceName(value.workspace);
  if (!workspace.ok) throw new UsageError("Give a registered workspace name with --allow-cuda.");
  const { image } = value;
  if (typeof image !== "string" || !immutableImage.test(image)) {
    throw new UsageError("Use an immutable SHA-256 image ID or name@sha256:DIGEST with --cuda-image.");
  }
  return { workspace: workspace.value, image };
}

class Refusal extends Error {
  readonly id: number;
  constructor(id: number, message: string) {
    super(message);
    this.id = id;
  }
}

function frame(kind: number, id: number, bytes: Uint8Array) {
  const out = Buffer.allocUnsafe(9 + bytes.length);
  out[0] = kind;
  out.writeUInt32BE(4 + bytes.length, 1);
  out.writeUInt32BE(id, 5);
  out.set(bytes, 9);
  return out;
}

function bounded(message: string) {
  const bytes = Buffer.from(message.replaceAll("\n", " "));
  return Buffer.concat([bytes.subarray(0, messageLimit), Buffer.from(bytes.length > messageLimit ? "...\n" : "\n")]);
}

function strings(value: unknown) {
  return Array.isArray(value) && value.every(item => typeof item === "string" && !item.includes("\0"))
    ? value as string[] : undefined;
}

function parse(line: Buffer, last: number): Request {
  const decoded = decodeJsonText(line.toString("utf8"));
  if (!decoded.ok) throw new Error("fabric: dropped a dispatch request that is not JSON");
  const value = decoded.value;
  if (!isRecord(value)) throw new Error("fabric: dropped a dispatch request that is not an object");
  const id = value.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > 0xffffffff) throw new Error("fabric: dropped a dispatch request without a valid id");
  const keys = Object.keys(value).sort().join(",");
  if (value.cancel === true && keys === "cancel,id") return { id, cancel: true };
  if (id <= last) throw new Error(`fabric: dropped dispatch request ${id}, which does not follow ${last}`);
  const terms = strings(value.terms), argv = strings(value.argv);
  if (keys !== "argv,id,terms" || !terms || !argv) throw new Refusal(id, "fabric: a dispatch request needs exactly id, terms and argv as strings");
  if (!terms.length) throw new Refusal(id, "fabric: name requirements before --, such as arm,linux");
  if (!argv.length) throw new Refusal(id, "fabric: name a command after --");
  return { id, terms, argv };
}

function checkArguments(name: string, terms: readonly string[], argv: readonly string[], cuda?: CudaGrant) {
  if (terms.length === 1 && terms[0] === "cuda") {
    if (!cuda) throw new Error("fabric: this shell has no CUDA grant");
    return ["on", "cuda", "--workspace", cuda.workspace, "--image", cuda.image, "--", ...argv];
  }
  let needs;
  try { needs = requirements(terms); } catch (error) { throw new Error(`fabric: ${(error as Error).message}`); }
  if (needs.backend === "wasm") throw new Error("fabric: a dispatched check runs in a native guest, so it cannot require wasm");
  return ["env", "check", name, "--requires", needs.terms.join(","), "--", ...argv];
}

function exitCode(code: number | null, signal: NodeJS.Signals | null) {
  if (code !== null) return code & 0xff;
  const number = signal ? constants.signals[signal] : undefined;
  return number ? 128 + number : 1;
}

export function shellDispatch(name: string, send: (frame: Buffer) => void | Promise<void>, signal: AbortSignal, cuda?: CudaGrant) {
  if (!name || name.startsWith("-")) throw new TypeError("Expected an environment name.");
  let last = 0;
  let pending: Buffer[] | undefined, pendingSize = 0, overflow = false;
  let active: { id: number; child: ChildProcess; done: Promise<void> } | undefined;
  let delivery: Promise<void> = Promise.resolve();

  const deliver = (out: Buffer) => {
    const next = delivery.then(() => {
      signal.throwIfAborted();
      return send(out);
    });
    delivery = next.catch(() => {});
    return next;
  };
  const refuse = (id: number, message: string) => {
    deliver(frame(Stderr, id, bounded(message))).catch(() => {});
    deliver(frame(Exit, id, Uint8Array.of(2))).catch(() => {});
  };

  const run = (id: number, args: string[]) => {
    const child = spawn(process.execPath, [mainModule, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => { child.kill("SIGTERM"); };
    const failed = new AbortController();
    const pump = async (stream: Readable, kind: number) => {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        if (failed.signal.aborted) continue;
        for (let at = 0; at < chunk.length; at += chunkLimit) {
          try { await deliver(frame(kind, id, chunk.subarray(at, at + chunkLimit))); } catch {
            failed.abort();
            stop();
            break;
          }
        }
      }
    };
    const exited = new Promise<number>(resolve => {
      child.once("error", () => { resolve(127); });
      child.once("close", (code, by) => { resolve(exitCode(code, by)); });
    });
    const listener = addAbortListener(signal, stop);
    const done = (async () => {
      const [code] = await Promise.all([exited, pump(child.stdout!, Stdout), pump(child.stderr!, Stderr)]);
      listener[Symbol.dispose]();
      active = undefined;
      if (!failed.signal.aborted) await deliver(frame(Exit, id, Uint8Array.of(code))).catch(() => {});
    })();
    active = { id, child, done };
  };

  const handle = (line: Buffer): string | undefined => {
    let request: Request;
    try { request = parse(line, last); } catch (error) {
      if (!(error instanceof Refusal)) return (error as Error).message;
      last = error.id;
      refuse(error.id, error.message);
      return;
    }
    if ("cancel" in request) {
      if (active?.id === request.id) active.child.kill("SIGTERM");
      return;
    }
    last = request.id;
    if (active) {
      refuse(request.id, `fabric: command ${active.id} is still running`);
      return;
    }
    let args;
    try { args = checkArguments(name, request.terms, request.argv, cuda); } catch (error) {
      refuse(request.id, (error as Error).message);
      return;
    }
    run(request.id, args);
  };

  return {
    stderr(bytes: Uint8Array): Uint8Array {
      const plain: Uint8Array[] = [];
      let at = 0;
      while (at < bytes.length) {
        if (!pending) {
          const start = bytes.indexOf(RS, at);
          const end = start < 0 ? bytes.length : start;
          if (end > at) plain.push(bytes.subarray(at, end));
          if (start < 0) break;
          pending = [Buffer.of(RS)];
          pendingSize = 1;
          overflow = false;
          at = start + 1;
          continue;
        }
        const newline = bytes.indexOf(LF, at);
        const end = newline < 0 ? bytes.length : newline + 1;
        pendingSize += end - at;
        if (pendingSize > requestLimit) overflow = true;
        else pending.push(Buffer.from(bytes.subarray(at, end)));
        at = end;
        if (newline < 0) break;
        const line = Buffer.concat(pending).subarray(1, -1);
        pending = undefined;
        const problem = overflow ? "fabric: dropped a dispatch request over 64 KiB"
          : signal.aborted ? undefined : handle(line);
        if (problem) plain.push(bounded(problem));
      }
      return plain.length === 1 ? plain[0]! : Buffer.concat(plain);
    },
    async settled() {
      await active?.done;
    },
  };
}
