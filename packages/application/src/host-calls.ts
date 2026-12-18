import { addAbortListener } from "node:events";
import type { SpanRunOptions } from "@fabric/client/span-run";
import { parseApplicationHostRequest } from "@fabric/contract/application";
import { peerSmallBytes } from "@fabric/contract/peer";
import { applicationVerb, isApplicationContract, type ApplicationContract, type Unary } from "./contract.ts";
import { ApplicationError } from "./errors.ts";
import { guestLines, protocolError } from "./guest-lines.ts";
import type { GuestServiceRunner } from "./guest-service.ts";
import { DEFAULT_REQUEST_TIMEOUT_MS, errorResponse, messageText, positiveLimit, resultResponse } from "./transport.ts";

export interface HostCallOptions<C extends ApplicationContract> extends Pick<SpanRunOptions, "cwd" | "env" | "signal" | "onStderr"> {
  readonly contract: C;
  /** Only the supplied unary functions are callable. The owner chooses their implementation and location. */
  readonly calls: {
    readonly [K in keyof C["verbs"]]?: C["verbs"][K] extends Unary<infer I, infer O>
      ? (input: I, options: { signal: AbortSignal }) => O | Promise<O> : never;
  };
  /** Total attempts for this command, including refused calls. Defaults to one. */
  readonly maxCalls?: number;
  /** Includes queueing and guest execution. Defaults to 30 seconds. */
  readonly timeoutMs?: number;
}

/** Reserve a guest command's stdout and stdin for serial application invocations and replies. */
export async function runWithHostCalls<C extends ApplicationContract, Result extends { exitCode: number | null }>(
  runner: GuestServiceRunner<Result>, command: string, args: readonly string[], options: HostCallOptions<C>,
): Promise<Result> {
  const { contract, calls, cwd, env, onStderr } = options;
  if (!isApplicationContract(contract)) throw new TypeError("Expected a compiled application contract.");
  const limit = positiveLimit(options.maxCalls, 1, "maxCalls");
  const timeout = positiveLimit(options.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "timeoutMs");
  const grants = new Map<string, (input: unknown, signal: AbortSignal) => Promise<unknown>>();
  for (const [name, handler] of Object.entries(calls)) {
    const verb = applicationVerb(contract, name);
    if (!verb || verb.stream || typeof handler !== "function") throw new TypeError("Expected a declared unary host function.");
    grants.set(name, async (input, signal) => {
      const result: unknown = await handler(verb.input.decode(input, "invalid-input"), { signal });
      return verb.output.decode(result, "invalid-output");
    });
  }
  if (!grants.size) throw new TypeError("Grant at least one host function.");

  const lifetime = new AbortController();
  const signal = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal;
  signal.throwIfAborted();
  let count = 0;
  let busy = false;
  let reply = Promise.withResolvers<Uint8Array | undefined>();
  using wake = addAbortListener(signal, () => reply.resolve(undefined));

  async function* stdin() {
    while (!signal.aborted) {
      const bytes = await reply.promise;
      if (!bytes || signal.aborted) return;
      reply = Promise.withResolvers();
      busy = false;
      yield bytes;
    }
  }

  const lines = guestLines(frame => {
    const request = parseApplicationHostRequest(frame);
    if (!request.ok || request.value.operation !== "invoke" || busy || count >= limit) throw protocolError();
    const { id, name, verb, input } = request.value;
    if (id !== String(count + 1)) throw protocolError();
    count++;
    busy = true;
    const invoke = name === contract.id ? grants.get(verb) : undefined;
    const refused = () => JSON.stringify(errorResponse(id, new Error("Host call failed")));
    const response = invoke
      ? invoke(input, signal).then(value => messageText(resultResponse(id, value), peerSmallBytes)).catch(refused)
      : Promise.resolve(refused());
    void response.then(text => {
      if (!signal.aborted) reply.resolve(Buffer.from(text + "\n"));
    });
  });
  const timer = setTimeout(() => lifetime.abort(new ApplicationError("guest-timeout", "Guest command deadline reached.")), timeout);
  try {
    const result = await runner.run(command, args, {
      ...(cwd !== undefined && { cwd }), ...(env && { env }), ...(onStderr && { onStderr }),
      signal, stdin: stdin(),
      onStdout(bytes) {
        if (signal.aborted) return;
        try { lines.write(bytes); } catch { lifetime.abort(protocolError()); }
      },
    });
    signal.throwIfAborted();
    if (result.exitCode === 0 && (busy || lines.partial)) throw protocolError();
    return result;
  } finally {
    clearTimeout(timer);
    lifetime.abort();
  }
}
