import { placeFleetJob } from "@fabric/client/provider-pool";
import type { GuestJob, GuestRoot, ProviderView, ReadyProviderView } from "@fabric/contract";
import { nativeVmMinimumMiB } from "@fabric/contract/membership";
import type { EnvironmentConfig } from "./environment-store.ts";
import { matchesRequirements, requirements } from "./requirements.ts";

export function placeEnvironment(record: EnvironmentConfig & { name: string }, views: readonly ProviderView[], root?: GuestRoot) {
  const backend = record.image ? "native-vm" : record.backend;
  const needs = record.requires && requirements(record.requires);
  const job: GuestJob = { isolation: "guest", where: { kind: "any" }, command: "/bin/sh", args: [],
    ...(backend && { backend }), ...(record.cpus !== undefined && { cpus: record.cpus }),
    ...(record.memoryMiB !== undefined && { memoryMiB: record.memoryMiB }),
    ...(record.network && { network: record.network }), ...(root && { root }) };
  const ready = views.filter(view => view.state === "ready");
  const span = record.placement === "span";
  const names = span ? record.members ?? [] : [];
  const requested = names.length ? names.map(name => {
    const matches = ready.filter(view => view.capabilities.id === name || view.capabilities.name === name);
    if (matches.length !== 1) throw new Error(matches.length
      ? `Multiple ready providers are named ${name}. Select a provider by ID.`
      : `No ready provider named ${name}. Check fabric status before starting ${record.name}.`);
    return matches[0]!;
  }) : ready;
  if (names.length && new Set(requested.map(view => view.capabilities.id)).size !== names.length) {
    throw new Error("Select each Span provider once.");
  }

  const sharedMemory = (members: readonly ReadyProviderView[]) =>
    record.memoryMiB ?? members.reduce((memory, view) => Math.min(memory, view.capabilities.limits.maxGuestMemoryMiB), 2048);
  const eligible = (job: GuestJob, view: ReadyProviderView) => {
    const { capabilities, offer } = view;
    if (needs && !matchesRequirements(needs, capabilities)) return;
    const native = capabilities.architecture === "arm64" && capabilities.backends.some(backend => backend.kind === "native-vm");
    const memoryMiB = job.memoryMiB ?? Math.min(2048, capabilities.limits.maxGuestMemoryMiB);
    if (backend === "native-vm" && (!native || memoryMiB < nativeVmMinimumMiB || (record.image && !offer.roots))) return;
    if (backend !== "wasm" && native && memoryMiB >= nativeVmMinimumMiB && capabilities.nativeAdmissionRefusal) return;
    // Span uses Wasm on hosts where its ARM64 native agent cannot run.
    const candidate = native ? view : { ...view, capabilities: { ...capabilities,
      backends: capabilities.backends.filter(backend => backend.kind !== "native-vm") } };
    return placeFleetJob(job, [candidate])?.view;
  };

  const initial = names.length ? { ...job, memoryMiB: sharedMemory(requested) } : job;
  const candidates = requested.flatMap(view => {
    const candidate = eligible(initial, view);
    if (candidate) return [candidate];
    if (names.length) throw new Error(`Provider ${view.capabilities.name} cannot admit ${record.name}. Check fabric status before retrying.`);
    return [];
  });
  if (!span) {
    const selected = placeFleetJob(job, candidates);
    if (!selected) throw new Error(`No ready fleet provider can admit ${record.name}. Check fabric status before retrying.`);
    return { providers: [selected.view], memoryMiB: record.memoryMiB };
  }
  const sized = { ...job, memoryMiB: sharedMemory(candidates) };
  const members = names.length ? candidates : candidates.filter(view => eligible(sized, view));
  const origin = placeFleetJob(sized, members)?.view;
  if (members.length < 2 || !origin) {
    throw new Error(`Environment ${record.name} needs at least two ready Span providers that can admit its guest. Check fabric status before retrying.`);
  }
  const others = members.filter(view => view !== origin);
  if (!names.length) others.sort((a, b) => a.capabilities.id.localeCompare(b.capabilities.id));
  return { providers: [origin, ...others], memoryMiB: sized.memoryMiB };
}
