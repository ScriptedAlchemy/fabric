import type { JsonValue } from "@fabric/contract";
import { ApplicationError } from "./errors.ts";
import { applicationVerb, isApplicationContract, type ApplicationContract, type Stream, type Unary } from "./contract.ts";
import { lazyStream } from "./stream.ts";
import type { ApplicationCallOptions } from "./types.ts";

/** The context a verified release passes to `open`. Resources and dependencies keep their host objects. */
export interface ExposedContext {
  readonly signal?: AbortSignal;
  readonly resources?: Readonly<Record<string, unknown>>;
  readonly dependencies?: Readonly<Record<string, unknown>>;
  readonly configuration?: JsonValue;
  readonly contractVersion?: number;
  readAsset?(path: string): Uint8Array | Promise<Uint8Array>;
}

type ServiceMethods<C extends ApplicationContract> = {
  [K in keyof C["verbs"]]: C["verbs"][K] extends Stream<infer I, infer O>
    ? (input: I, options?: ApplicationCallOptions) => AsyncIterable<O>
    : C["verbs"][K] extends Unary<infer I, infer O>
      ? (input: I, options?: ApplicationCallOptions) => O | Promise<O>
      : never;
};

/**
 * Builds the current `{ descriptor, open }` release ABI from a contract.
 * `open` returns the factory's object unchanged and adds a validating `invoke`,
 * and a validating `stream` when the contract has a streaming verb.
 */
export function expose<C extends ApplicationContract, T extends ServiceMethods<C>>(
  contract: C,
  openService: (context: ExposedContext) => T | Promise<T>,
): { readonly descriptor: C["descriptor"]; open(context: ExposedContext): Promise<T> } {
  if (!isApplicationContract(contract)) {
    throw new ApplicationError("invalid-contract", "expose() needs a contract built with capability().");
  }
  const descriptor = contract.descriptor;
  const hasStreams = descriptor.verbs.some(verb => verb.stream === true);
  return {
    descriptor,
    async open(context) {
      const opened = await openService(context);
      if (opened === null || typeof opened !== "object") {
        throw new ApplicationError("invalid-contract", `Opened ${contract.id} must be an object.`);
      }
      try {
        const method = (verb: string, streaming: boolean) => {
          const declared = applicationVerb(contract, verb);
          if (declared === undefined) throw new ApplicationError("unknown-verb", `${contract.id} has no ${verb} verb`);
          if ((declared.stream === true) !== streaming) {
            throw new ApplicationError("unknown-verb", `${contract.id} ${verb} is a ${streaming ? "unary" : "streaming"} verb`);
          }
          const call: unknown = Reflect.get(opened, verb);
          if (typeof call !== "function") throw new ApplicationError("unknown-verb", `${contract.id} has no ${verb} method`);
          return { declared, call };
        };
        const invoke = async (verb: string, input: unknown, options?: ApplicationCallOptions) => {
          options?.signal?.throwIfAborted();
          const { declared, call } = method(verb, false);
          const decoded = declared.input.decode(input, "invalid-input");
          const output: unknown = await call.call(opened, decoded, options);
          return declared.output.decode(output, "invalid-output");
        };
        const stream = (verb: string, input: unknown, options?: ApplicationCallOptions) => lazyStream(signal => {
          const { declared, call } = method(verb, true);
          return {
            source: call.call(opened, declared.input.decode(input, "invalid-input"), { ...options, signal }),
            item: (value: unknown) => declared.output.decode(value, "invalid-output"),
          };
        }, options);
        const supplied = hasStreams ? { invoke, stream } : { invoke };
        for (const entry of Object.keys(supplied)) {
          if (typeof Reflect.get(opened, entry) === "function") {
            throw new ApplicationError("invalid-contract", `expose() supplies ${entry}(); the opened object cannot define its own.`);
          }
        }
        for (const { name } of descriptor.verbs) {
          if (typeof Reflect.get(opened, name) !== "function") {
            throw new ApplicationError("invalid-contract", `Opened ${contract.id} has no ${name} method.`);
          }
        }
        for (const [entry, value] of Object.entries(supplied)) {
          Object.defineProperty(opened, entry, { value, enumerable: true, writable: false, configurable: false });
        }
        return opened;
      } catch (error) {
        // The caller never received this object, so the adapter still owns its cleanup.
        try {
          const asyncDispose: unknown = Reflect.get(opened, Symbol.asyncDispose);
          const dispose: unknown = typeof asyncDispose === "function" ? asyncDispose : Reflect.get(opened, "close");
          if (typeof dispose === "function") await dispose.call(opened);
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], "Exposed service startup cleanup failed");
        }
        throw error;
      }
    },
  };
}
