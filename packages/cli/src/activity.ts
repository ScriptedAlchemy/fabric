import { parseProviderId } from "@fabric/contract";
import type { ProviderId } from "@fabric/contract";
import { membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { MembershipHttpError, membershipReply, pinnedRequest } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import type { LinkInterface } from "@fabric/contract/transports";
import { isRecord } from "@fabric/contract/wire";
import type { membershipClient } from "@fabric/client/discovery-enrollment";
import { readProviderIdentity } from "@fabric/provider/provider-identity";
import { runningMembership } from "./enrollment.ts";
import { readHistory } from "./jobs.ts";
import type { Job } from "./jobs.ts";

export const activityPath = "/v1/membership/activity";
export const activityJobLimit = 64;
const providerLimit = 8;
const requestMs = 4_000;
const jobId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const liveStates = ["starting", "admitted", "running", "detached", "cancelling"] as const;
/** `active` is an unfinished job in any other recorded state. */
export type ActivityState = typeof liveStates[number] | "active";

export interface ActivityJob {
  id: string;
  state: ActivityState;
  /** Measured on the source's clock. */
  ageMs: number;
  /** The providers running the job. Empty until one admits it. */
  providers: ProviderId[];
}

/** `at` is the source's clock. `active` counts every unfinished job, and `jobs` holds the newest of them. */
export type Activity =
  | { at: number; history: "absent" }
  | { at: number; history: "present"; active: number; jobs: ActivityJob[] };

export type SourceActivity =
  | { source: ProviderId; state: "current"; observedAt: number; activity: Activity }
  | { source: ProviderId; state: "unshared" }
  | { source: ProviderId; state: "unavailable"; why: string };

function providerIds(values: readonly unknown[]) {
  return values.flatMap(value => {
    const id = parseProviderId(value);
    return id.ok ? [id.value] : [];
  });
}

function summarize(job: Job, at: number): ActivityJob | undefined {
  if (typeof job.id !== "string" || !jobId.test(job.id) || !Number.isSafeInteger(job.started)) return undefined;
  const state = liveStates.find(live => live === job.state) ?? "active";
  const providers = Array.isArray(job.providers) ? providerIds(job.providers).slice(0, providerLimit) : [];
  return { id: job.id, state, ageMs: Math.max(0, at - job.started), providers };
}

export async function readActivity(home: string): Promise<Activity> {
  using store = await readHistory(home);
  const at = Date.now();
  if (!store) return { at, history: "absent" };
  const active = store.list().filter(job => job.finished === undefined).flatMap(job => summarize(job, at) ?? []);
  return { at, history: "present", active: active.length, jobs: active.slice(0, activityJobLimit) };
}

function invalid(): never {
  throw new TypeError("The source returned an invalid activity summary");
}

function count(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return invalid();
  return value;
}

export function parseActivity(value: unknown): Activity {
  if (!isRecord(value)) return invalid();
  const fields = Object.keys(value).length;
  const at = count(value.at);
  if (value.history === "absent" && fields === 2) return { at, history: "absent" };
  if (value.history !== "present" || fields !== 4 || !Array.isArray(value.jobs) || value.jobs.length > activityJobLimit) return invalid();
  const active = count(value.active);
  if (active < value.jobs.length) return invalid();
  const jobs = value.jobs.map((item: unknown): ActivityJob => {
    if (!isRecord(item) || Object.keys(item).length !== 4) return invalid();
    const { id, providers: listed } = item;
    const state = [...liveStates, "active" as const].find(known => known === item.state);
    if (typeof id !== "string" || !jobId.test(id) || !state || !Array.isArray(listed) || listed.length > providerLimit) return invalid();
    const providers = providerIds(listed);
    if (providers.length !== listed.length) return invalid();
    return { id, state, ageMs: count(item.ageMs), providers };
  });
  return { at, history: "present", active, jobs };
}

export interface ActivityViewer {
  readonly client: Pick<ReturnType<typeof membershipClient>, "providers" | "grant">;
  readonly key: IdentityKey & { readonly id: ProviderId };
  readonly localLinks?: readonly LinkInterface[];
}

function redactedReason(error: unknown) {
  if (error instanceof MembershipHttpError && (error.status === 401 || error.status === 403)) return "The fabric refused this viewer's grant";
  if (error instanceof MembershipHttpError) return "Activity is unavailable";
  if (error instanceof TypeError) return "The provider sent an invalid summary";
  if (error instanceof Error && error.name === "TimeoutError") return "The provider did not answer in time";
  return "Could not reach the provider";
}

async function ask({ client, key, localLinks }: ActivityViewer, address: ProviderAddress, enrolled: ReadonlySet<ProviderId>,
  signal: AbortSignal | undefined): Promise<SourceActivity> {
  const source = address.id;
  const stop = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(requestMs)]);
  try {
    const token = await client.grant(source, "guest-jobs", stop);
    const response = await pinnedRequest(address, activityPath, { localLinks, signal: stop, headers: { authorization: `Bearer ${token}` } }, key);
    const activity = await membershipReply(response, bytes => parseActivity(membershipWire.document(bytes)), membershipBodyLimit);
    if (activity.history === "absent") return { source, state: "current", observedAt: Date.now(), activity };
    const jobs = activity.jobs.map(job => ({ ...job, providers: job.providers.filter(id => enrolled.has(id)) }));
    return { source, state: "current", observedAt: Date.now(), activity: { ...activity, jobs } };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof MembershipHttpError && error.status === 404) return { source, state: "unshared" };
    return { source, state: "unavailable", why: redactedReason(error) };
  }
}

export async function sourceActivity(viewer: ActivityViewer, { signal }: { signal?: AbortSignal } = {}): Promise<SourceActivity[]> {
  const enrolled = await viewer.client.providers(signal);
  const ids = new Set(enrolled.map(address => address.id));
  return Promise.all(enrolled.filter(address => address.id !== viewer.key.id).map(address => ask(viewer, address, ids, signal)));
}

export async function fleetActivity(home: string, options: { signal?: AbortSignal } = {}): Promise<SourceActivity[]> {
  const { enrollment, local, client } = await runningMembership(home);
  const key = await readProviderIdentity(home);
  if (key.id !== enrollment.access.id) throw new Error("Local TLS identity does not match enrollment");
  return sourceActivity({ client, key, localLinks: local }, options);
}
