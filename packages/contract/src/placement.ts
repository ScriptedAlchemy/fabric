import type {
  Job,
  PlacedJob,
  ProviderId,
  ProviderView,
  Refusal,
  WorkspaceName,
} from "./types.ts";

export type PlacementResult =
  | { readonly ok: true; readonly value: PlacedJob }
  | { readonly ok: false; readonly error: Refusal };

export type WorkspaceOwnership =
  | { readonly ok: true; readonly owner: ProviderId }
  | { readonly ok: false; readonly error: Extract<Refusal, { readonly kind: "ambiguous-owner" }> };

export type WorkspaceOwners = ReadonlyMap<string, WorkspaceOwnership>;

export function placeJob(
  job: Job,
  providerId: ProviderId,
  owners?: WorkspaceOwners,
): PlacementResult {
  if (job.isolation === "guest") {
    if (job.where.kind === "provider" && job.where.id !== providerId) {
      return {
        ok: false,
        error: { kind: "provider-mismatch", pinned: job.where.id, requested: providerId },
      };
    }
    return {
      ok: true,
      value: { ...job, provider: providerId, where: { kind: "provider", id: providerId } } as PlacedJob,
    };
  }

  const cwd = job.where.cwd;
  const workspace = cwd.split("/")[2] ?? "";
  const ownership = owners?.get(workspace);
  if (ownership === undefined) {
    return { ok: false, error: { kind: "no-owner", cwd, workspaces: [] } };
  }
  if (!ownership.ok) return { ok: false, error: ownership.error };
  if (ownership.owner !== providerId) {
    return {
      ok: false,
      error: { kind: "provider-mismatch", pinned: ownership.owner, requested: providerId },
    };
  }
  return { ok: true, value: { ...job, provider: providerId } as PlacedJob };
}

export function assertPlacedFor(placed: PlacedJob, providerId: ProviderId): PlacementResult {
  const bound = placed.isolation === "guest" ? placed.where.id : placed.provider;
  if (placed.provider !== providerId || bound !== providerId) {
    const pinned = placed.provider === providerId ? bound : placed.provider;
    return {
      ok: false,
      error: { kind: "provider-mismatch", pinned, requested: providerId },
    };
  }
  return { ok: true, value: placed };
}

export function workspaceOwners(views: readonly ProviderView[]): WorkspaceOwners {
  const claims = new Map<WorkspaceName, ProviderId[]>();
  for (const view of views) {
    if (view.state === "unreachable") continue;
    for (const workspace of view.capabilities.workspaces) {
      const owners = claims.get(workspace) ?? [];
      if (!owners.includes(view.capabilities.id)) owners.push(view.capabilities.id);
      claims.set(workspace, owners);
    }
  }

  const result = new Map<string, WorkspaceOwnership>();
  for (const [workspace, owners] of claims) {
    const owner = owners[0];
    if (owners.length === 1 && owner !== undefined) {
      result.set(workspace, { ok: true, owner });
    } else {
      result.set(workspace, { ok: false, error: { kind: "ambiguous-owner", workspace, providers: owners } });
    }
  }
  return result;
}
