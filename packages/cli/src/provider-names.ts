import { providerIdentity as identity } from "@fabric/client/discovery-registry";
import type { ProviderView, ReadyProviderView } from "@fabric/contract";
import { UsageError } from "./usage.ts";

function editDistance(a: string, b: string) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** Names within a third of their length of the requested one, or that contain it, nearest first. */
function closeMatches(name: string, known: readonly string[]) {
  const wanted = name.toLowerCase();
  return [...new Set(known)].map(candidate => ({ candidate, distance: editDistance(wanted, candidate.toLowerCase()) }))
    .filter(({ candidate, distance }) => distance <= Math.max(2, Math.floor(candidate.length / 3)) ||
      candidate.toLowerCase().includes(wanted) || wanted.includes(candidate.toLowerCase()))
    .sort((a, b) => a.distance - b.distance || a.candidate.localeCompare(b.candidate))
    .slice(0, 3).map(({ candidate }) => candidate);
}

/**
 * Why no single ready provider answers to `name`, and what to do next: the ready names, close matches, and the
 * reason a known provider is not ready.
 */
export function unknownProviderMessage(views: readonly ProviderView[], name: string) {
  const known = views.filter(view => identity(view).name === name || identity(view).id === name);
  const ready = known.filter(view => view.state === "ready");
  if (ready.length > 1) {
    return `Multiple ready providers are named ${name}. Use a provider ID: ${ready.map(view => identity(view).id).join(", ")}.`;
  }
  const readyNames = [...new Set(views.flatMap(view => view.state === "ready" ? [view.capabilities.name] : []))].sort();
  const listed = readyNames.length ? `Ready providers: ${readyNames.join(", ")}.` : "No providers are ready.";
  const away = known.find(view => view.state === "unreachable");
  if (away?.state === "unreachable") {
    return `No ready provider named ${name}. ${away.name} is enrolled but unreachable: ${away.why}` +
      `${/[.!?]$/.test(away.why) ? "" : "."} ${away.fix ?? "Check fabric service status on that machine."} ${listed}`;
  }
  const close = closeMatches(name, views.map(view => identity(view).name));
  // A provider this process never reached has only its ID, so the requested name may be one of these.
  const unnamed = views.flatMap(view => view.state === "unreachable" && view.name === view.id ? [`${view.id} (${view.why})`] : []);
  const unreachable = unnamed.length ? ` Unreachable providers whose names are unknown: ${unnamed.slice(0, 3).join(", ")}.` : "";
  return `No ready provider named ${name}.${close.length ? ` Did you mean ${close.join(" or ")}?` : ""} ${listed}${unreachable} Check fabric status.`;
}

/** The one ready provider named or identified by `name`, or a usage error naming the next step. */
export function namedReadyProvider(views: readonly ProviderView[], name: string): ReadyProviderView {
  const matches = views.filter((view): view is ReadyProviderView =>
    view.state === "ready" && (view.capabilities.name === name || view.capabilities.id === name));
  if (matches.length === 1) return matches[0]!;
  throw new UsageError(unknownProviderMessage(views, name));
}

/**
 * Remembers provider names as selection saw them. A provider that becomes unreachable, or that a registry has
 * listed only as unreachable, still has the name it was selected by, so job history never falls back to its ID.
 */
export class ProviderNames {
  #names = new Map<string, string>();

  constructor(views: Iterable<ProviderView> = []) {
    this.see(views);
  }

  see(views: Iterable<ProviderView>) {
    for (const view of views) this.remember(identity(view));
    return this;
  }

  /** Keeps a name a receipt or scheduler reported. A name that is only the ID adds nothing. */
  remember({ id, name }: { readonly id: string; readonly name: string }) {
    if (name !== id) this.#names.set(id, name);
    return this;
  }

  name(id: string, current: Iterable<ProviderView> = []) {
    return this.see(current).#names.get(id) ?? id;
  }
}
