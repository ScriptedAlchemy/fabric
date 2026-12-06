import { PlacedGuestJob, PlacedProcessJob } from "./types.ts";
import type {
  CloseUnion,
  Job,
  PlacedJob,
  ProviderId,
  ProviderView,
  Refusal,
  WorkspaceName,
} from "./types.ts";

export type PlacementResult = CloseUnion<
  | { readonly ok: true; readonly value: PlacedJob }
  | { readonly ok: false; readonly error: Refusal }
>;

export type WorkspaceOwnership = CloseUnion<
  | { readonly ok: true; readonly owner: ProviderId }
  | {
      readonly ok: false;
      readonly error: Extract<Refusal, { readonly kind: "ambiguous-owner" | "owner-unavailable" }>;
    }
>;

export class WorkspaceOwners implements ReadonlyMap<string, WorkspaceOwnership> {
  readonly #entries: Map<string, WorkspaceOwnership>;

  constructor(entries: Iterable<readonly [string, WorkspaceOwnership]>) {
    this.#entries = new Map();
    for (const [name, ownership] of entries) {
      if (ownership.ok) {
        this.#entries.set(name, Object.freeze({ ...ownership }));
      } else {
        const error = ownership.error.kind === "ambiguous-owner"
          ? { ...ownership.error, providers: Object.freeze([...ownership.error.providers]) }
          : { ...ownership.error };
        this.#entries.set(name, Object.freeze({ ok: false, error: Object.freeze(error) }));
      }
    }
    Object.freeze(this);
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string): WorkspaceOwnership | undefined {
    return this.#entries.get(key);
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  entries(): MapIterator<[string, WorkspaceOwnership]> {
    return this.#entries.entries();
  }

  keys(): MapIterator<string> {
    return this.#entries.keys();
  }

  values(): MapIterator<WorkspaceOwnership> {
    return this.#entries.values();
  }

  forEach(
    callbackfn: (value: WorkspaceOwnership, key: string, map: ReadonlyMap<string, WorkspaceOwnership>) => void,
    thisArg?: unknown,
  ): void {
    this.#entries.forEach((value, key) => callbackfn.call(thisArg, value, key, this));
  }

  [Symbol.iterator](): MapIterator<[string, WorkspaceOwnership]> {
    return this.entries();
  }
}

interface PlacementAuthority {
  readonly provider: ProviderId;
  readonly isolation: "guest" | "process";
  readonly cwd?: string;
}

const placements = new WeakMap<PlacedJob, PlacementAuthority>();
const issuedOwners = new WeakSet<WorkspaceOwners>();

function mismatch(pinned: ProviderId, requested: ProviderId): PlacementResult {
  return { ok: false, error: { kind: "provider-mismatch", pinned, requested } };
}

function issue(placed: PlacedJob, authority: PlacementAuthority): PlacementResult {
  placements.set(placed, authority);
  return { ok: true, value: placed };
}

export function placeJob(
  job: Job,
  providerId: ProviderId,
  owners?: WorkspaceOwners,
): PlacementResult {
  if (job.isolation === "guest") {
    if (job.where.kind === "provider" && job.where.id !== providerId) {
      return mismatch(job.where.id, providerId);
    }
    return issue(new PlacedGuestJob(job, providerId), { provider: providerId, isolation: "guest" });
  }

  const cwd = job.where.cwd;
  const workspace = cwd.split("/")[2] ?? "";
  const ownership = owners !== undefined && issuedOwners.has(owners)
    ? owners.get(workspace)
    : undefined;
  if (ownership === undefined) {
    return { ok: false, error: { kind: "no-owner", cwd, workspaces: [] } };
  }
  if (!ownership.ok) return { ok: false, error: ownership.error };
  if (ownership.owner !== providerId) return mismatch(ownership.owner, providerId);
  return issue(new PlacedProcessJob(job, providerId), { provider: providerId, isolation: "process", cwd });
}

export function assertPlacedFor(placed: PlacedJob, providerId: ProviderId): PlacementResult {
  const authority = placements.get(placed);
  const unchanged = authority !== undefined &&
    authority.provider === placed.provider &&
    authority.isolation === placed.isolation &&
    placed.provider === providerId &&
    (placed.isolation === "guest"
      ? placed.where.kind === "provider" && placed.where.id === authority.provider
      : placed.where.kind === "workspace" && placed.where.cwd === authority.cwd);
  if (!unchanged) return mismatch(authority?.provider ?? placed.provider, providerId);
  return { ok: true, value: placed };
}

interface WorkspaceClaim {
  readonly provider: ProviderId;
  readonly state: ProviderView["state"];
  readonly why: string;
}

function claimFor(view: ProviderView): WorkspaceClaim {
  if (view.state === "ready") {
    return { provider: view.capabilities.id, state: "ready", why: "" };
  }
  if (view.state === "unreachable") {
    return {
      provider: view.id,
      state: view.state,
      why: `Provider ${view.id} is unreachable: ${view.why}`,
    };
  }
  if (view.state === "code-untrusted") {
    return {
      provider: view.capabilities.id,
      state: view.state,
      why: `Provider ${view.capabilities.id} has not been trusted to run its release code.`,
    };
  }
  return {
    provider: view.capabilities.id,
    state: view.state,
    why: `Provider ${view.capabilities.id} is incompatible with fabric.run: ${view.reason.kind}.`,
  };
}

export function workspaceOwners(views: readonly ProviderView[]): WorkspaceOwners {
  const claims = new Map<WorkspaceName, WorkspaceClaim[]>();
  for (const view of views) {
    const claim = claimFor(view);
    const workspaces = view.state === "unreachable" ? view.workspaces ?? [] : view.capabilities.workspaces;
    for (const workspace of workspaces) {
      const owners = claims.get(workspace) ?? [];
      const previous = owners.findIndex((owner) => owner.provider === claim.provider);
      if (previous < 0) owners.push(claim);
      else if (claim.state === "ready") owners[previous] = claim;
      claims.set(workspace, owners);
    }
  }

  const result: [string, WorkspaceOwnership][] = [];
  for (const [workspace, owners] of claims) {
    const owner = owners[0];
    if (owners.length === 1 && owner !== undefined) {
      result.push([workspace, owner.state === "ready"
        ? { ok: true, owner: owner.provider }
        : {
            ok: false,
            error: {
              kind: "owner-unavailable",
              workspace,
              provider: owner.provider,
              state: owner.state,
              why: owner.why,
            },
          }]);
    } else {
      result.push([workspace, {
        ok: false,
        error: {
          kind: "ambiguous-owner",
          workspace,
          providers: owners.map((claim) => claim.provider),
        },
      }]);
    }
  }
  const issued = new WorkspaceOwners(result);
  issuedOwners.add(issued);
  return issued;
}
