import type { CapabilityLoadOptions, FabricClient, LoadedCapability, TaskArguments, TaskCallOptions } from "./sdk.ts";

type DynamicOptions = NonNullable<Parameters<typeof import("./sdk.ts").createFabric>[0]>;
export type BindingOptions = Omit<DynamicOptions, "releases"> & {
  releases?: Omit<NonNullable<DynamicOptions["releases"]>, "pins">;
};

type NamedPlacement<T, Provider extends string> = T extends { on: string } ? { on: Provider } : T;
type NamedOptions<T, Provider extends string, Workspace extends string = never, Pin extends string = never, Task = never> = {
  [K in keyof T]: K extends "on" | "origin" ? Provider
    : K extends "providers" ? readonly Provider[]
    : K extends "placement" ? NamedPlacement<Required<T>[K], Provider>
    : K extends "allowCuda" ? Omit<NonNullable<T[K]>, "workspace"> & { workspace: Workspace }
    : K extends "fromTask" ? { name: Task; pin: Pin }
    : T[K];
};
type NamedMethods<T, Provider extends string> = {
  [K in keyof T]: T[K] extends (...args: infer Args) => infer Result
    ? (...args: { [I in keyof Args]: NamedOptions<Args[I], Provider> }) => Result
    : T[K];
};

type EnvironmentApi = FabricClient["environments"];
type Environment<Provider extends string> = NamedMethods<ReturnType<EnvironmentApi["get"]>, Provider>;
type Environments<Provider extends string, Workspace extends string, Pin extends string, Task> =
  Omit<EnvironmentApi, "get" | "create" | "fork"> & {
    get: (...args: Parameters<EnvironmentApi["get"]>) => Environment<Provider>;
    create: (name: Parameters<EnvironmentApi["create"]>[0],
      options?: NamedOptions<Parameters<EnvironmentApi["create"]>[1], Provider, Workspace, Pin, Task>) => Promise<Environment<Provider>>;
    fork: (...args: Parameters<EnvironmentApi["fork"]>) => Promise<Environment<Provider>>;
  };

type EnvironmentTasks<Inputs> = {
  [Name in keyof Inputs]: Inputs[Name] extends [unknown, { workspace: string }] ? never : Name;
}[keyof Inputs];

type PlacementMethods = Pick<FabricClient, "run" | "submit" | "plan" | "task" | "session">;
type TaskResult = ReturnType<FabricClient["call"]>;
type TaskInputs<T> = { [Name in keyof T]: [TaskArguments, TaskCallOptions?] };
type LoadOptions<Provider extends string> = Omit<CapabilityLoadOptions, "from"> & { from?: Provider };

export type BindingTaskOptions<Provider extends string> = Omit<TaskCallOptions, "from" | "workspace" | "project"> & { from?: Provider };
export type BindingTaskMethods<Inputs extends TaskInputs<Inputs>> = {
  [Name in keyof Inputs]: (...args: Inputs[Name]) => TaskResult;
};

export type BindingClient<Provider extends string, Workspace extends string, Pin extends string,
  Inputs extends TaskInputs<Inputs>,
  Versions extends { [Name in keyof Versions]: number }> =
  Omit<FabricClient, keyof PlacementMethods | "call" | "tasks" | "capabilities" | "environments" | "services"> &
  NamedMethods<PlacementMethods, Provider> & {
    call(...request: { [Name in keyof Inputs]: [name: Name, ...Inputs[Name]] }[keyof Inputs]): TaskResult;
    tasks: BindingTaskMethods<Inputs>;
    listTasks(options?: LoadOptions<Provider>): ReturnType<FabricClient["tasks"]>;
    capabilities: Omit<FabricClient["capabilities"], "load"> & {
      load<T = unknown>(...request: { [Name in keyof Versions]: [name: Name, contractVersion: Versions[Name], options?: LoadOptions<Provider>] }[keyof Versions]): Promise<LoadedCapability<T>>;
    };
    environments: Environments<Provider, Workspace, Pin, EnvironmentTasks<Inputs>>;
    services(from: Provider, ...args: Parameters<FabricClient["services"]> extends [string, ...infer Rest] ? Rest : never): ReturnType<FabricClient["services"]>;
  };
