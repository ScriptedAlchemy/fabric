import { providerIdAt } from "./identifiers.ts";
import type { ParseResult, ProviderId } from "./types.ts";
import { decodeJsonText, fail, literalAt, numberAt, ok, onlyFields, recordAt, stringAt } from "./validation.ts";

/**
 * Where one provider's update to a preview commit stands. The provider accepts it in `staging`, then a helper outside
 * the service swaps the installation, starts the new build beside the old one in `restarting`, verifies it and rolls back
 * on failure. Phases after `rolling-back` are terminal. No provider enters `draining` or `busy` any more. A state that an
 * earlier build saved can still name them, and a provider that cannot read its saved state does not start.
 */
export const providerUpdatePhases = ["staging", "draining", "swapping", "restarting", "verifying", "rolling-back",
  "updated", "current", "busy", "cancelled", "failed", "rolled-back"] as const;
export type ProviderUpdatePhase = (typeof providerUpdatePhases)[number];
export const providerUpdateTerminal: ReadonlySet<ProviderUpdatePhase> = new Set(providerUpdatePhases.slice(6));
/** Before the swap an update can still be cancelled without touching the installation. */
export const providerUpdateCancellable: ReadonlySet<ProviderUpdatePhase> = new Set(["staging", "draining"]);

export interface ProviderUpdateState {
  readonly schema: 1;
  /** Chosen by the requester, so a start it retries after losing the reply finds the same update. */
  readonly id: string;
  readonly commit: string;
  readonly requester: ProviderId;
  readonly phase: ProviderUpdatePhase;
  /** The version the provider ran when it accepted the update, and the one the commit installs. */
  readonly from: string;
  readonly to: string;
  /** When the replaced build is stopped if its jobs have not ended, in milliseconds since the epoch. */
  readonly deadline: number;
  readonly at: number;
  readonly why?: string;
  /** The launcher of the managed installation being replaced. */
  readonly launcher: string;
  /** The process that accepted the update. A verified handover runs a different one. */
  readonly provider: number;
  /** Only in a state saved by a build that paused its provider for an update. */
  readonly quietUntil?: string;
}

export type ProviderUpdateRequest =
  | { readonly kind: "start"; readonly id: string; readonly commit: string; readonly drainMs: number }
  | { readonly kind: "status" | "cancel"; readonly id: string };

export type ProviderUpdateReply = { readonly state: ProviderUpdateState } | { readonly refused: string };

/** A replaced build may finish its jobs for at most a week. */
export const maxUpdateDrainMs = 7 * 24 * 3_600_000;
const updateBytes = 64 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const commit = /^[0-9a-f]{40}$/;
const text = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function previewVersion(sha: string) {
  return `0.0.0-preview.${sha}`;
}

function document(bytes: Uint8Array | string, what: string) {
  if (typeof bytes !== "string" && bytes.byteLength > updateBytes) return fail("$", "invalid-value", `${what} exceeds 64 KiB.`);
  let source: string;
  try { source = typeof bytes === "string" ? bytes : utf8.decode(bytes); }
  catch { return fail("$", "invalid-value", `${what} must be UTF-8.`); }
  const decoded = decodeJsonText(source, { maxBytes: updateBytes });
  return decoded.ok ? recordAt(decoded.value, "$") : decoded;
}

function pattern(value: unknown, path: string, expected: RegExp, description: string): ParseResult<string> {
  const parsed = stringAt(value, path, true);
  if (!parsed.ok) return parsed;
  return expected.test(parsed.value) ? parsed : fail(path, "invalid-value", `Expected ${description}.`);
}

export function encodeProviderUpdate(value: ProviderUpdateRequest | ProviderUpdateReply | ProviderUpdateState) {
  return text.encode(JSON.stringify(value));
}

export function parseProviderUpdateRequest(bytes: Uint8Array): ParseResult<ProviderUpdateRequest> {
  const record = document(bytes, "A provider update request");
  if (!record.ok) return record;
  const kind = literalAt(record.value.kind, ["start", "status", "cancel"] as const, "$.kind");
  if (!kind.ok) return kind;
  const extra = onlyFields(record.value, kind.value === "start" ? ["kind", "id", "commit", "drainMs"] : ["kind", "id"], "$");
  if (extra) return extra;
  const id = pattern(record.value.id, "$.id", uuid, "a lowercase UUID");
  if (!id.ok) return id;
  if (kind.value !== "start") return ok({ kind: kind.value, id: id.value });
  const sha = pattern(record.value.commit, "$.commit", commit, "a full 40-character commit SHA");
  if (!sha.ok) return sha;
  const drainMs = numberAt(record.value.drainMs, "$.drainMs", { integer: true, minimum: 0, maximum: maxUpdateDrainMs });
  if (!drainMs.ok) return drainMs;
  return ok({ kind: "start", id: id.value, commit: sha.value, drainMs: drainMs.value });
}

function stateAt(value: unknown, path: string): ParseResult<ProviderUpdateState> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const r = record.value;
  const extra = onlyFields(r, ["schema", "id", "commit", "requester", "phase", "from", "to", "deadline", "at", "why",
    "launcher", "provider", "quietUntil"], path);
  if (extra) return extra;
  if (r.schema !== 1) return fail(`${path}.schema`, "invalid-value", "Expected schema 1.");
  const id = pattern(r.id, `${path}.id`, uuid, "a lowercase UUID");
  if (!id.ok) return id;
  const sha = pattern(r.commit, `${path}.commit`, commit, "a full 40-character commit SHA");
  if (!sha.ok) return sha;
  const requester = providerIdAt(r.requester, `${path}.requester`);
  if (!requester.ok) return requester;
  const phase = literalAt(r.phase, providerUpdatePhases, `${path}.phase`);
  if (!phase.ok) return phase;
  const from = stringAt(r.from, `${path}.from`, true, 256);
  if (!from.ok) return from;
  const to = stringAt(r.to, `${path}.to`, true, 256);
  if (!to.ok) return to;
  const times = { deadline: r.deadline, at: r.at, provider: r.provider };
  const numbers: Record<string, number> = {};
  for (const [key, item] of Object.entries(times)) {
    const parsed = numberAt(item, `${path}.${key}`, { integer: true, minimum: 0 });
    if (!parsed.ok) return parsed;
    numbers[key] = parsed.value;
  }
  const launcher = stringAt(r.launcher, `${path}.launcher`, true, 4096);
  if (!launcher.ok) return launcher;
  const why = r.why === undefined ? undefined : stringAt(r.why, `${path}.why`, true, 4096);
  if (why && !why.ok) return why;
  const quietUntil = r.quietUntil === undefined ? undefined : stringAt(r.quietUntil, `${path}.quietUntil`, true, 64);
  if (quietUntil && !quietUntil.ok) return quietUntil;
  return ok({
    schema: 1, id: id.value, commit: sha.value, requester: requester.value, phase: phase.value, from: from.value, to: to.value,
    deadline: numbers.deadline!, at: numbers.at!, launcher: launcher.value, provider: numbers.provider!,
    ...(why && { why: why.value }), ...(quietUntil && { quietUntil: quietUntil.value }),
  });
}

export function parseProviderUpdateState(bytes: Uint8Array | string): ParseResult<ProviderUpdateState> {
  const record = document(bytes, "A provider update state");
  return record.ok ? stateAt(record.value, "$") : record;
}

export function parseProviderUpdateReply(bytes: Uint8Array): ParseResult<ProviderUpdateReply> {
  const record = document(bytes, "A provider update reply");
  if (!record.ok) return record;
  if (record.value.refused !== undefined) {
    const extra = onlyFields(record.value, ["refused"], "$");
    if (extra) return extra;
    const refused = stringAt(record.value.refused, "$.refused", true, 4096);
    return refused.ok ? ok({ refused: refused.value }) : refused;
  }
  const extra = onlyFields(record.value, ["state"], "$");
  if (extra) return extra;
  const state = stateAt(record.value.state, "$.state");
  return state.ok ? ok({ state: state.value }) : state;
}
