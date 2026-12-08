import type { JsonValue } from "@fabric/contract";
import { ApplicationError } from "./errors.ts";
import { applicationVerb, isApplicationContract, type ApplicationContract, type Unary } from "./contract.ts";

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
  [K in keyof C["verbs"]]: C["verbs"][K] extends Unary<infer I, infer O>
    ? (input: I) => O | Promise<O>
    : never;
};

/**
 * Builds the current `{ descriptor, open }` release ABI from a contract.
 * `open` returns the factory's object unchanged and adds a validating `invoke`.
 */
export function expose<C extends ApplicationContract, T extends ServiceMethods<C>>(
  contract: C,
  openService: (context: ExposedContext) => T | Promise<T>,
): { readonly descriptor: C["descriptor"]; open(context: ExposedContext): Promise<T> } {
  if (!isApplicationContract(contract)) {
    throw new ApplicationError("invalid-contract", "expose() needs a contract built with capability().");
  }
  const descriptor = contract.descriptor;
  return {
    descriptor,
    async open(context) {
      const opened = await openService(context);
      if (opened === null || typeof opened !== "object") {
        throw new ApplicationError("invalid-contract", `Opened ${contract.id} must be an object.`);
      }
      if (typeof Reflect.get(opened, "invoke") === "function") {
        throw new ApplicationError("invalid-contract", "expose() supplies invoke(); the opened object cannot define its own.");
      }
      for (const name of Object.keys(contract.verbs)) {
        if (typeof Reflect.get(opened, name) !== "function") {
          throw new ApplicationError("invalid-contract", `Opened ${contract.id} has no ${name} method.`);
        }
      }
      const invoke = async (verb: string, input: unknown, options?: { readonly signal?: AbortSignal }) => {
        options?.signal?.throwIfAborted();
        const declared = applicationVerb(contract, verb);
        if (declared === undefined) throw new ApplicationError("unknown-verb", `${contract.id} has no ${verb} verb`);
        const method: unknown = Reflect.get(opened, verb);
        if (typeof method !== "function") throw new ApplicationError("unknown-verb", `${contract.id} has no ${verb} method`);
        const decoded = declared.input.decode(input, "invalid-input");
        const output: unknown = await method.call(opened, decoded);
        return declared.output.decode(output, "invalid-output");
      };
      Object.defineProperty(opened, "invoke", { value: invoke, enumerable: true, writable: false, configurable: false });
      return opened;
    },
  };
}
