import type {
  Job,
  PlacedJob,
  ProviderId,
  ProviderView,
  Refusal,
  WorkspaceName,
} from "./types.ts";

export function placeJob(
  job: Job,
  providerId: ProviderId,
): { readonly ok: true; readonly value: PlacedJob } | { readonly ok: false; readonly error: Refusal } {
  if (job.isolation === "process") return { ok: true, value: job as PlacedJob };
  if (job.where.kind === "provider" && job.where.id !== providerId) {
    return {
      ok: false,
      error: { kind: "provider-mismatch", pinned: job.where.id, requested: providerId },
    };
  }
  const placed = { ...job, where: { kind: "provider", id: providerId } as const };
  return { ok: true, value: placed as PlacedJob };
}

type WorkspaceOwnership =
  | { readonly ok: true; readonly owner: ProviderId }
  | { readonly ok: false; readonly error: Extract<Refusal, { readonly kind: "ambiguous-owner" }> };

export function workspaceOwners(views: readonly ProviderView[]): ReadonlyMap<string, WorkspaceOwnership> {
  const claims = new Map<WorkspaceName, ProviderId[]>();
  for (const view of views) {
    if (!("capabilities" in view)) continue;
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
