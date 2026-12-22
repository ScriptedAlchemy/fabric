import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { JobResult, Outcome } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { removeTree } from "./environment-store.ts";
import { callHandle } from "./machine-call.ts";
import type { ItemSink } from "./machine-call.ts";
import { bundleMachine, startCommand } from "./machine-bundle.ts";
import { replyReader } from "./machine-reply.ts";
import { fleetRun } from "./machine-run.ts";
import type { MachineOptions, Run } from "./machine-run.ts";
import { requireJson } from "./machine-wire.ts";
import { stagingScratch } from "./staging.ts";

export type { MachineOptions } from "./machine-run.ts";

type AnyFunction = (...args: never[]) => unknown;
type FunctionNames<M> = { [K in keyof M]: M[K] extends AnyFunction ? K : never }[keyof M];

/** One call, for options that depend on it. */
export type MachineCall<M> = { [K in FunctionNames<M>]: M[K] extends (...args: infer A) => unknown ? { readonly name: K; readonly args: A } : never }[FunctionNames<M>];

/** An async generator's items arrive as it yields them. Leaving the loop stops its job. Anything else arrives as a promise. */
type Answer<R> = R extends AsyncIterable<infer Item> ? AsyncIterable<Item> : Promise<Awaited<R>>;

/** The functions of a module, each running as a job of its own. */
export type Machine<M> = {
  readonly [K in FunctionNames<M>]: M[K] extends (...args: infer A) => infer R ? (...args: A) => Answer<R> : never;
} & {
  /** The same functions with other options. No module can export a function of this name. */
  with(options: MachineOptions): Machine<M>;
};

/** The call ended without an answer from the function. `outcome` says whose fault it was. */
export class MachineError extends Error {
  override readonly name = "MachineError";
  readonly outcome: Outcome;
  readonly job?: string;
  readonly machine?: string;

  constructor(call: string, { outcome, reason, id, machine }: JobResult) {
    super(`${call} ended as ${outcome}${machine ? ` on ${machine}` : ""}${id ? ` (job ${id})` : ""}. ${reason ?? "The function gave no answer."}`);
    this.outcome = outcome;
    if (id) this.job = id;
    if (machine) this.machine = machine;
  }
}

/** The bundle is built once and named by its digest. Building runs none of its code. */
async function build(entry: string) {
  const scratch = await stagingScratch(fabricHome(), "bundle");
  try {
    const bytes = await bundleMachine(entry, scratch);
    return { bytes, digest: createHash("sha256").update(bytes).digest("hex") };
  } finally { await removeTree(scratch); }
}

/** `machine()` with another way to run a command. */
export function machineOn(run: Run) {
  return <M>(entry: string, base: string, options: MachineOptions | ((call: MachineCall<M>) => MachineOptions) = {}): Machine<M> => {
    const directory = dirname(fileURLToPath(base));
    const file = resolve(directory, entry);
    let bundle: ReturnType<typeof build> | undefined;

    async function call(name: string, args: unknown[], overrides: MachineOptions, item: ItemSink, stop: AbortSignal) {
      requireJson(args, `The arguments of ${name}`);
      const nonce = randomUUID();
      const { source = false, inputs = {}, onStdout, ...rest } = {
        ...typeof options === "function" ? options({ name, args } as MachineCall<M>) : options, ...overrides,
      };
      // Written now, so that the caller can change its arguments while the call waits.
      const stdin = Buffer.from(JSON.stringify({ nonce, name, args, files: source !== false }) + "\n");
      const signal = rest.signal ? AbortSignal.any([rest.signal, stop]) : stop;
      signal.throwIfAborted();
      bundle ??= build(file).catch(error => { bundle = undefined; throw error; });
      const { bytes, digest } = await bundle;
      // Every call sends its own copy, after the call on the first line, and its machine checks the digest before any of it runs.
      const reader = replyReader(nonce, { output: onStdout, item });
      const result = await run(startCommand(digest), {
        ...rest, signal, source: source && resolve(directory, source), stdin: [stdin, bytes], onStdout: chunk => reader.write(chunk),
        inputs: Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, resolve(directory, value)])),
      });
      const reply = await reader.finish();
      if (reply?.type === "throw") throw reply.reason;
      if (!reply || result.outcome !== "passed") throw new MachineError(name, result);
      return reply.value;
    }

    const functions = (overrides: MachineOptions): Machine<M> => new Proxy(Object.freeze({}), {
      get(_, name) {
        if (name === "with") return (more: MachineOptions) => functions({ ...overrides, ...more });
        // A promise that resolves to this object must not take it for another promise.
        if (typeof name === "symbol" || name === "then") return undefined;
        return (...args: unknown[]) => callHandle((item, stop) => call(name, args, overrides, item, stop));
      },
    }) as Machine<M>;
    return functions({});
  };
}

/**
 * The functions of the module `entry`, as if imported, except that each call runs on a machine that has room.
 *
 *     export const checks = machine<typeof import("./ci/checks.ts")>("./ci/checks.ts", import.meta.url, { image: "node:26" });
 */
export const machine = machineOn(fleetRun);
