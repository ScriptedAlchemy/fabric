import { parsePublisherId, parseSha256 } from "@fabric/contract";
import { nativeVmMinimumMiB, wasmCpuStateRefusal, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import { fabricHome } from "@fabric/provider/provider-identity";
import type { EnvironmentConfig } from "./environment-store.ts";
import { selectTask } from "./remote-task.ts";
import { requirements } from "./requirements.ts";
import { discoverCapabilities } from "./sdk-capabilities.ts";
import { UsageError } from "./usage.ts";

export interface TaskSource {
  name: string;
  pin: string;
}

type EnvironmentTask = Pick<EnvironmentConfig, "image" | "cpus" | "memoryMiB" | "backend" | "requires"> & {
  placement: "fleet" | "span";
  files?: "project";
  task: TaskSource;
};

function taskName(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new UsageError("Supply a valid task name, such as repo.test, with --from-task.");
  }
  return value;
}

function taskPin(value: unknown) {
  const parts = typeof value === "string" ? value.split("@") : [];
  const publisher = parsePublisherId(parts[0]);
  const artifactManifest = parseSha256(parts[1]);
  if (parts.length !== 2 || !publisher.ok || !artifactManifest.ok) {
    throw new UsageError("--from-task requires one explicit --pin PUBLISHER@DIGEST.");
  }
  return { publisher: publisher.value, artifactManifest: artifactManifest.value };
}

export function parseTaskSource(value: unknown): TaskSource {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, "name") || !Object.hasOwn(value, "pin")) {
    throw new UsageError("Invalid environment task source. Expected a task name and release pin.");
  }
  const name = taskName(Reflect.get(value, "name"));
  const { publisher, artifactManifest } = taskPin(Reflect.get(value, "pin"));
  return { name, pin: `${publisher}@${artifactManifest}` };
}

export async function environmentTask(name: string, pin: string, signal: AbortSignal): Promise<EnvironmentTask> {
  name = taskName(name);
  const release = taskPin(pin);
  const capabilities = discoverCapabilities(fabricHome(), { pins: [release] });
  const { task } = selectTask(await capabilities.tasks(undefined, signal, name), name);
  signal.throwIfAborted();
  const { execution, image, cpus, memoryMiB, files, requires } = task;
  if (execution === "workspace") throw new UsageError("Host workspace tasks cannot create a guest environment.");

  const needs = requires && requirements(requires);
  if (needs?.architecture === "amd64") {
    throw new UsageError("Persistent native guests need ARM64. Use fabric on x64 for a one-shot job.");
  }
  const backend = image ? "native-vm" : needs?.backend;
  if (backend === "native-vm" && memoryMiB !== undefined && memoryMiB < nativeVmMinimumMiB) {
    throw new UsageError(`A native guest needs at least ${nativeVmMinimumMiB} MiB.`);
  }
  if (backend === "wasm") {
    if (memoryMiB !== undefined && memoryMiB > wasmGuestMaximumMiB) {
      throw new UsageError(`A Wasm guest takes at most ${wasmGuestMaximumMiB} MiB.`);
    }
    const refusal = wasmCpuStateRefusal(cpus ?? 1, memoryMiB ?? wasmGuestMaximumMiB);
    if (refusal) throw new UsageError(refusal);
  }
  return {
    placement: execution === "span" ? "span" : "fleet", task: { name, pin },
    ...(image !== undefined && { image }), ...(cpus !== undefined && { cpus }),
    ...(memoryMiB !== undefined && { memoryMiB }), ...(backend !== undefined && { backend }),
    ...(needs && { requires: needs.terms }), ...(files !== undefined && { files }),
  };
}
