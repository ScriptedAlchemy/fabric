import { createApplicationFabric } from "@fabric/application/fabric";
import { ApplicationError } from "@fabric/application/errors";
import type { ApplicationContract } from "@fabric/application/contract";
import type {
  ApplicationCallOptions,
  ApplicationHost,
  ApplicationServiceInfo,
  ContractServiceDefinition,
  TypedServiceHandle,
} from "@fabric/application/types";
import { untilAbort } from "@fabric/client/abort";
import type { JsonValue } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { discoverMembership } from "./enrollment.ts";
import { connectProviderApplicationHost } from "./remote-origin.ts";
import { serviceTracer, traceError } from "./sdk-trace.ts";
import type { ServiceStep, TraceObserver, TraceProvider } from "./sdk-trace.ts";

export interface ServiceCallOptions extends ApplicationCallOptions {
  /** Receives a redacted timeline of this one call. */
  readonly onTrace?: TraceObserver;
}

export type ServiceHandle<C extends ApplicationContract> = TypedServiceHandle<C, ServiceCallOptions>;

export interface ServiceSessionOptions {
  readonly home?: string;
  /** Cancels only the connection attempt. */
  readonly signal?: AbortSignal;
}

export interface ServiceSession extends AsyncDisposable {
  readonly provider: Required<TraceProvider>;
  readonly host: string;
  /** Starts a service this session owns until the handle closes it or the session ends. */
  create<C extends ApplicationContract>(definition: Omit<ContractServiceDefinition<C>, "placement">, options?: ServiceCallOptions): Promise<ServiceHandle<C>>;
  /** Observes an existing service. Ending the session detaches without ending the service. */
  attach<C extends ApplicationContract>(name: string, contract: C, expectedRelease?: string, options?: ServiceCallOptions): Promise<ServiceHandle<C>>;
  /** Ends the services this session created, then the connection. A failed close keeps both so it can be retried. */
  dispose(): Promise<void>;
}

type Settled = Omit<Extract<ServiceStep, { phase: "settled" }>, "phase">;

function tracedItems(items: AsyncIterator<JsonValue>, settle: (fields: Settled) => void, options?: ServiceCallOptions): AsyncIterator<JsonValue> {
  let count = 0;
  function failed(error: unknown): never {
    settle({ ...traceError(error, options?.signal), items: count });
    throw error;
  }
  return {
    async next() {
      const next = await items.next().catch(failed);
      if (next.done) settle({ outcome: "succeeded", items: count });
      else count++;
      return next;
    },
    async return(value?: unknown) {
      const ended = items.return ? await items.return(value).catch(failed) : { done: true as const, value: undefined };
      settle({ outcome: options?.signal?.aborted ? "cancelled" : "returned", items: count });
      return ended;
    },
  };
}

function forwarded(options?: ServiceCallOptions) {
  const signal = options?.signal;
  return signal ? { signal } : {};
}

function tracedHost(host: ApplicationHost, provider: Required<TraceProvider>): ApplicationHost {
  const releases = new Map<string, string>();
  const confirmed = async (info: Promise<ApplicationServiceInfo>) => {
    const value = await info;
    releases.set(value.name, value.release);
    return value;
  };
  const begin = (operation: "invoke" | "stream", service: string, verb: string, options?: ServiceCallOptions) => {
    if (!options?.onTrace) return undefined;
    const step = serviceTracer(options.onTrace, { operation, service, host: host.id, provider, verb });
    const release = releases.get(service);
    step({ phase: "requested", ...(release !== undefined && { release }) });
    let settled = false;
    return (fields: Settled) => {
      if (settled) return;
      settled = true;
      step({ phase: "settled", ...fields });
    };
  };
  const { stream } = host;
  return {
    ...host,
    create: (request, options) => confirmed(host.create(request, options)),
    inspect: name => confirmed(host.inspect(name)),
    async invoke(name, verb, input, options?: ServiceCallOptions) {
      const settle = begin("invoke", name, verb, options);
      try {
        const result = await host.invoke(name, verb, input, forwarded(options));
        settle?.({ outcome: "succeeded" });
        return result;
      } catch (error) {
        settle?.(traceError(error, options?.signal));
        throw error;
      }
    },
    ...(stream && {
      stream(name: string, verb: string, input: unknown, options?: ServiceCallOptions): AsyncIterable<JsonValue> {
        const settle = begin("stream", name, verb, options);
        const source = stream.call(host, name, verb, input, forwarded(options));
        if (!settle) return source;
        return { [Symbol.asyncIterator]: () => tracedItems(source[Symbol.asyncIterator](), settle, options) };
      },
    }),
  };
}

/** Opens an enrolled provider's application host with an owner's lifetime, using the coordinator's typed handles. */
export async function connectServices(from: string, hostId: string, { home = fabricHome(), signal }: ServiceSessionOptions = {}): Promise<ServiceSession> {
  const membership = await untilAbort(() => discoverMembership(home), signal);
  const { provider, host: connection } = await connectProviderApplicationHost(membership, from, hostId, home, signal);
  const fabric = createApplicationFabric({ hosts: [tracedHost(connection, provider)] });

  async function open<C extends ApplicationContract>(operation: "create" | "attach", service: string, contract: C,
    options: ServiceCallOptions | undefined, release: string | undefined, run: () => Promise<TypedServiceHandle<C>>): Promise<ServiceHandle<C>> {
    const step = options?.onTrace && serviceTracer(options.onTrace, { operation, service, host: hostId, provider });
    step?.({ phase: "requested", capability: contract.id, contractVersion: contract.version, ...(release !== undefined && { release }) });
    try {
      const handle = await run();
      step?.({ phase: "settled", outcome: "succeeded", release: handle.info.release });
      return handle;
    } catch (error) {
      step?.({ phase: "settled", ...traceError(error, options?.signal) });
      throw error;
    }
  }

  let disposing: Promise<void> | undefined;
  const dispose = () => disposing ??= (async () => {
    await fabric.dispose();
    await connection.dispose();
  })().catch(error => { disposing = undefined; throw error; });

  return {
    provider, host: hostId, dispose,
    [Symbol.asyncDispose]: dispose,
    create(definition, options) {
      const callOptions = forwarded(options);
      return open("create", definition.name, definition.contract, options, definition.release,
        () => fabric.create({ ...definition }, callOptions));
    },
    attach(name, contract, expectedRelease, options) {
      return open("attach", name, contract, options, expectedRelease, async () => {
        const signal = options?.signal;
        const handle = await untilAbort(() => fabric.attach({ host: hostId, name }, contract), signal, late => late.detach());
        if (expectedRelease !== undefined && handle.info.release !== expectedRelease) {
          handle.detach();
          throw new ApplicationError("release-mismatch", `${hostId}/${name} runs another release than the one expected.`);
        }
        return handle;
      });
    },
  };
}
