// `fabric fleet update`: one provider at a time, each through the update operation on its peer session.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { ProviderAddress } from "@fabric/contract/membership";
import { peerOperation, peerSmallBytes } from "@fabric/contract/peer";
import {
  encodeProviderUpdate, maxUpdateDrainMs, parseProviderUpdateReply, providerUpdateTerminal,
} from "@fabric/contract/update";
import type { ProviderUpdateRequest, ProviderUpdateState } from "@fabric/contract/update";
import { PeerSessions } from "@fabric/peer";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { errorMessage } from "@fabric/contract/wire";
import { discoverMembership } from "./enrollment.ts";
import { defaultRetireMs } from "./supervised.ts";
import { duration, fleetUpdateUsage, UsageError } from "./usage.ts";

/** How long a provider may take to download, verify, swap, hand over and, if needed, roll back. */
const settleMs = 30 * 60_000;
const pollMs = 1_000;

type Result = { name: string; phase: string; from?: string; to?: string; why?: string };

export async function fleetCommand(args: string[], signal: AbortSignal) {
  const [action, ...rest] = args;
  if (action !== "update") throw new UsageError(`Usage\n  ${fleetUpdateUsage}`);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true,
    options: { providers: { type: "string" }, deadline: { type: "string" } } });
  const [commit] = positionals;
  if (positionals.length !== 1 || !commit || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new UsageError(`Use ${fleetUpdateUsage} with a full 40-character commit SHA.`);
  }
  const drainMs = values.deadline === undefined ? defaultRetireMs : duration("deadline", values.deadline);
  if (drainMs > maxUpdateDrainMs) throw new UsageError("--deadline allows at most 7d.");
  const home = fabricHome();
  const { registry, self, local } = await discoverMembership(home);
  const views = registry.list();
  const named = values.providers?.split(",").map(entry => entry.trim()).filter(Boolean);
  for (const name of named ?? []) {
    if (!views.some(view => (view.state === "ready" ? view.capabilities.name : view.name) === name || view.id === name)) {
      throw new UsageError(`No enrolled provider named ${name}. See fabric status.`);
    }
  }
  const selected = views.map(view => view.state === "ready"
    ? { id: view.capabilities.id, name: view.capabilities.name, ready: true }
    : { id: view.id ?? "", name: view.name, ready: false })
    .filter(view => !named || named.includes(view.id) || named.includes(view.name))
    // This machine's provider goes last, so the others update under the release that drives them.
    .sort((a, b) => Number(a.id === self.id) - Number(b.id === self.id) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const key = await providerIdentity(home);
  const sessions = new PeerSessions({ key, localLinks: local, admit: async () => false, async handle() { return { error: 1 }; } });
  const results: Result[] = [];
  let interrupted = false;
  try {
    for (const provider of selected) {
      if (interrupted) { results.push({ name: provider.name, phase: "skipped", why: "The update was cancelled." }); continue; }
      const target = provider.ready && provider.id ? registry.target(provider.id) : undefined;
      if (!target) { results.push({ name: provider.name, phase: "unreachable", why: "Check fabric status on that machine." }); continue; }
      const outcome = await updateProvider(sessions, target, provider.name, commit, drainMs, signal);
      results.push(outcome);
      interrupted = signal.aborted;
    }
  } finally {
    sessions.close();
  }
  for (const { name, phase, from, to, why } of results) {
    const versions = from && to && phase !== "current" ? ` ${from} -> ${phase === "updated" ? to : from}` : to ? ` ${to}` : "";
    process.stdout.write(`${name}  ${phase}${versions}${why ? `  ${why}` : ""}\n`);
  }
  if (interrupted) return 130;
  return results.every(result => result.phase === "updated" || result.phase === "current") ? 0 : 1;
}

async function call(sessions: PeerSessions, target: ProviderAddress, request: ProviderUpdateRequest, signal: AbortSignal) {
  const session = await sessions.connect(target, signal);
  const body = encodeProviderUpdate(request);
  const reply = parseProviderUpdateReply(await session.frames.exchange({ operation: peerOperation.update,
    stream: session.frames.newStream(), requested: peerSmallBytes, body }, signal));
  if (!reply.ok) throw new Error(`Invalid update reply at ${reply.error.path}. ${reply.error.message}`);
  return reply.value;
}

/** Starts the update and follows it to a terminal phase, across the provider's restart. Cancels it when `signal` aborts. */
async function updateProvider(sessions: PeerSessions, target: ProviderAddress, name: string, commit: string, drainMs: number,
  signal: AbortSignal): Promise<Result> {
  if (signal.aborted) return { name, phase: "skipped", why: "The update was cancelled before it started." };
  const id = randomUUID();
  // A provider from before handovers waits for its jobs, up to the deadline, before it swaps.
  const until = Date.now() + drainMs + settleMs;
  let state: ProviderUpdateState | undefined;
  let lastError = "";
  const report = (next: ProviderUpdateState) => {
    if (next.phase !== state?.phase) process.stderr.write(`fabric: ${name} ${next.phase}${next.why ? `. ${next.why}` : ""}\n`);
    state = next;
  };
  // A start whose reply was lost is retried with the same ID, which the provider answers with the update it accepted.
  for (let request: ProviderUpdateRequest = { kind: "start", id, commit, drainMs }; ;) {
    if (signal.aborted && request.kind !== "cancel") request = { kind: "cancel", id };
    try {
      const reply = await call(sessions, target, request, AbortSignal.any([AbortSignal.timeout(10_000),
        ...(request.kind === "cancel" ? [] : [signal])]));
      if ("refused" in reply) {
        if (request.kind === "cancel") return { name, phase: state?.phase ?? "unknown", why: reply.refused };
        return { name, phase: "refused", why: reply.refused };
      }
      report(reply.state);
      if (providerUpdateTerminal.has(reply.state.phase)) {
        const { phase, from, to, why } = reply.state;
        return { name, phase, from, to, ...(why && { why }) };
      }
      if (request.kind === "start") request = { kind: "status", id };
    } catch (error) {
      // The new build takes over during the update, and this session can end with the old one.
      lastError = errorMessage(error);
      if (request.kind === "cancel" && state === undefined) return { name, phase: "unknown", why: lastError };
    }
    if (signal.aborted && request.kind !== "cancel") continue;
    if (Date.now() >= until) return { name, phase: state?.phase ?? "unknown", why: `No result before the deadline. ${lastError}`.trim() };
    await delay(pollMs, undefined, request.kind === "cancel" ? {} : { signal }).catch(() => {});
  }
}
