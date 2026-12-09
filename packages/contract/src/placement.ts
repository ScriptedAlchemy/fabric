import type { CloseUnion, ProviderId, ProviderView, Refusal, WorkspaceName } from "./types.ts";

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
  return new WorkspaceOwners(result);
}
