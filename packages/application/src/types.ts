import type { CapabilityDescriptor, JsonValue } from "@fabric/contract";
import type { ApplicationServiceInfo, ApplicationServiceReference, ApplicationServiceRequest } from "@fabric/contract/application";
import type { ApplicationContract, Stream, Unary } from "./contract.ts";

export type { ApplicationServiceInfo, ApplicationServiceReference, ApplicationServiceRequest } from "@fabric/contract/application";

export interface ApplicationCallOptions {
  readonly signal?: AbortSignal;
}

/** A host owns instances. A connection or an observer does not own their lifetime. */
export interface ApplicationHost {
  readonly id: string;
  readonly kind: "local" | "worker" | "http" | "peer" | "guest";
  readonly resources: readonly string[];
  /** Successful names remain reserved for this host's lifetime; failed startup may be retried. */
  create(request: ApplicationServiceRequest, options?: ApplicationCallOptions): Promise<ApplicationServiceInfo>;
  /** Atomically fence this creation on this host incarnation and end only its matching instance. */
  cancelCreate?(name: string, creation: string): Promise<void>;
  inspect(name: string): Promise<ApplicationServiceInfo>;
  invoke(name: string, verb: string, input: unknown, options?: ApplicationCallOptions): Promise<JsonValue>;
  /**
   * Starts a streaming verb on the first pull and never replays it. The stream holds the service
   * until its iterator ends, and ends on return, abort, or the service closing.
   */
  stream?(name: string, verb: string, input: unknown, options?: ApplicationCallOptions): AsyncIterable<JsonValue>;
  retain(name: string, owner: ApplicationServiceReference, options?: ApplicationCallOptions): Promise<void>;
  release(name: string, owner: ApplicationServiceReference, options?: ApplicationCallOptions): Promise<void>;
  close(name: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface ApplicationModuleRequest {
  readonly capability: string;
  readonly release?: string;
  readonly contractVersion?: number;
}

export interface ApplicationModuleContext {
  readonly signal: AbortSignal;
  readonly resources: Readonly<Record<string, unknown>>;
  readonly dependencies: Readonly<Record<string, unknown>>;
  readonly configuration?: JsonValue;
}

export interface LoadedApplicationCapability {
  readonly release: string;
  readonly contractVersion: number;
  readonly descriptor: CapabilityDescriptor;
  /** The actual opened object, only available to trusted code on this host. */
  readonly instance: unknown;
  invoke(verb: string, input: unknown, options?: ApplicationCallOptions): Promise<JsonValue>;
  /** Present when the opened instance streams. `close` waits for every stream to return first. */
  stream?(verb: string, input: unknown, options?: ApplicationCallOptions): AsyncIterable<JsonValue>;
  close(): Promise<void>;
}

export type ApplicationModuleLoader = (
  request: ApplicationModuleRequest,
  context: ApplicationModuleContext,
) => Promise<LoadedApplicationCapability>;

export interface LocalApplicationHostOptions {
  readonly id: string;
  readonly load: ApplicationModuleLoader;
  readonly resources?: Readonly<Record<string, unknown>>;
  /** Explicitly configured peers; never discovered or trusted from a call argument. */
  readonly resolveHost?: (id: string) => ApplicationHost | undefined | Promise<ApplicationHost | undefined>;
}

export interface LocalApplicationHost extends ApplicationHost {
  readonly kind: "local";
  stream(name: string, verb: string, input: unknown, options?: ApplicationCallOptions): AsyncIterable<JsonValue>;
  registerResource(name: string, value: unknown): void;
  localInstance(name: string): unknown;
  /** A coordinator supplies peers without replacing an operator's configured resolver. */
  connect(resolve: (id: string) => ApplicationHost | undefined): () => void;
}

export type ApplicationPlacement =
  | { readonly host: string; readonly near?: never; readonly with?: never }
  | { readonly near: string; readonly host?: never; readonly with?: never }
  | { readonly with: string | ApplicationServiceReference; readonly host?: never; readonly near?: never };

/** A service started from a compiled contract, which names its capability id and version. */
export interface ContractServiceDefinition<C extends ApplicationContract> {
  readonly name: string;
  readonly contract: C;
  readonly placement?: ApplicationPlacement;
  readonly release?: string;
  readonly configuration?: JsonValue;
  readonly resources?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string | ApplicationServiceReference>>;
}

type ReservedHandleName = keyof ApplicationServiceHandle | "then";

type VerbCall<V, Options> = V extends Stream<infer I, infer O>
  ? (input: I, options?: Options) => AsyncIterable<O>
  : V extends Unary<infer I, infer O>
    ? (input: I, options?: Options) => Promise<O>
    : never;

/** An owned or observing handle with one method for each non-reserved verb. A streaming verb returns its items. */
export type TypedServiceHandle<C extends ApplicationContract, Options extends ApplicationCallOptions = ApplicationCallOptions> = ApplicationServiceHandle<Options> & {
  readonly [K in keyof C["verbs"] as K extends ReservedHandleName ? never : K]: VerbCall<C["verbs"][K], Options>;
};

export interface ApplicationServiceHandle<Options extends ApplicationCallOptions = ApplicationCallOptions> {
  readonly info: ApplicationServiceInfo;
  /** Same-host callers can use the original object without serialization. */
  readonly local: unknown;
  invoke(verb: string, input: unknown, options?: Options): Promise<JsonValue>;
  /** Starts on the first pull. Detaching, closing, aborting, or returning the iterator ends it. */
  stream(verb: string, input: unknown, options?: Options): AsyncIterable<JsonValue>;
  /** Explicitly ends the service; attach and detach alone do not end it. */
  close(): Promise<void>;
  detach(): void;
}

export interface ApplicationFabricOptions {
  readonly hosts?: readonly ApplicationHost[];
}

export interface ApplicationFabric extends AsyncDisposable {
  registerHost(host: ApplicationHost): void;
  listHosts(): readonly { readonly id: string; readonly kind: ApplicationHost["kind"]; readonly resources: readonly string[] }[];
  /** Lists confirmed services; an uncertain create still reserves its name until cleanup succeeds. */
  list(): readonly ApplicationServiceInfo[];
  create<C extends ApplicationContract>(definition: ContractServiceDefinition<C>, options?: ApplicationCallOptions): Promise<TypedServiceHandle<C>>;
  attach<C extends ApplicationContract>(reference: ApplicationServiceReference, contract: C): Promise<TypedServiceHandle<C>>;
  close(name: string, options?: { readonly cascade?: boolean }): Promise<void>;
  /** Closes only the coordinator's own services, or rejects on unresolved ownership. Hosts remain caller-owned. */
  dispose(): Promise<void>;
}
