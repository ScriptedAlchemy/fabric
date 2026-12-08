import type { CapabilityDescriptor, JsonValue } from "@fabric/contract";
import type { ApplicationServiceInfo, ApplicationServiceReference, ApplicationServiceRequest } from "@fabric/contract/application";
import type { ApplicationContract, Unary } from "./contract.ts";

export type { ApplicationServiceInfo, ApplicationServiceReference, ApplicationServiceRequest } from "@fabric/contract/application";

export interface ApplicationCallOptions {
  readonly signal?: AbortSignal;
}

/** A host owns instances. A connection or an observer does not own their lifetime. */
export interface ApplicationHost {
  readonly id: string;
  readonly kind: "local" | "worker" | "http";
  readonly resources: readonly string[];
  /** Successful names remain reserved for this host's lifetime; failed startup may be retried. */
  create(request: ApplicationServiceRequest, options?: ApplicationCallOptions): Promise<ApplicationServiceInfo>;
  inspect(name: string): Promise<ApplicationServiceInfo>;
  invoke(name: string, verb: string, input: unknown, options?: ApplicationCallOptions): Promise<JsonValue>;
  retain(name: string, owner: ApplicationServiceReference, options?: ApplicationCallOptions): Promise<void>;
  release(name: string, owner: ApplicationServiceReference, options?: ApplicationCallOptions): Promise<void>;
  close(name: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface ApplicationModuleRequest {
  readonly capability: string;
  readonly release?: string;
  readonly contracts?: readonly number[];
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
  registerResource(name: string, value: unknown): void;
  localInstance(name: string): unknown;
  /** A coordinator supplies peers without replacing an operator's configured resolver. */
  connect(resolve: (id: string) => ApplicationHost | undefined): () => void;
}

export type ApplicationPlacement =
  | { readonly host: string; readonly near?: never; readonly with?: never }
  | { readonly near: string; readonly host?: never; readonly with?: never }
  | { readonly with: string | ApplicationServiceReference; readonly host?: never; readonly near?: never };

interface ServiceBindings {
  readonly name: string;
  readonly placement?: ApplicationPlacement;
  readonly release?: string;
  readonly contracts?: readonly number[];
  readonly configuration?: JsonValue;
  readonly resources?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string | ApplicationServiceReference>>;
}

export interface ApplicationServiceDefinition extends ServiceBindings {
  readonly capability: string;
}

/** A service started from a compiled contract. `capability` is the contract id when omitted. */
export interface ContractServiceDefinition<C extends ApplicationContract> extends ServiceBindings {
  readonly contract: C;
  readonly capability?: string;
}

type ReservedHandleName = "invoke" | "close" | "detach" | "info" | "local" | "then";

type VerbCall<V> = V extends Unary<infer I, infer O>
  ? (input: I, options?: ApplicationCallOptions) => Promise<O>
  : never;

/** An owned or observing handle with one asynchronous method for each non-reserved verb. */
export type TypedServiceHandle<C extends ApplicationContract> = ApplicationServiceHandle & {
  readonly [K in keyof C["verbs"] as K extends ReservedHandleName ? never : K]: VerbCall<C["verbs"][K]>;
};

export interface ApplicationServiceHandle {
  readonly info: ApplicationServiceInfo;
  /** Same-host callers can use the original object without serialization. */
  readonly local: unknown;
  invoke(verb: string, input: unknown, options?: ApplicationCallOptions): Promise<JsonValue>;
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
  list(): readonly ApplicationServiceInfo[];
  create<C extends ApplicationContract>(definition: ContractServiceDefinition<C>, options?: ApplicationCallOptions): Promise<TypedServiceHandle<C>>;
  create(definition: ApplicationServiceDefinition, options?: ApplicationCallOptions): Promise<ApplicationServiceHandle>;
  attach<C extends ApplicationContract>(reference: ApplicationServiceReference, contract: C): Promise<TypedServiceHandle<C>>;
  attach(reference: ApplicationServiceReference): Promise<ApplicationServiceHandle>;
  close(name: string, options?: { readonly cascade?: boolean }): Promise<void>;
  /** Closes only services this coordinator created. Hosts remain owned by their caller. */
  dispose(): Promise<void>;
}
