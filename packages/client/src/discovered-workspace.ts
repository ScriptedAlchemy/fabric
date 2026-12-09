import { parseWorkspacePath } from "@fabric/contract";
import type { JobEvent, ProcessJob, ProviderId, WorkspacePath } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import { MembershipHttpError } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { declaredLinks } from "@fabric/contract/transports";
import { PeerJobClient, WorkspaceClientError } from "./peer-jobs.ts";
import type { membershipClient } from "./discovery-enrollment.ts";
import type { ProviderRegistry } from "./discovery-registry.ts";

export function discoveredWorkspace({ registry, client, identity, self }: {
  registry: ProviderRegistry;
  client: ReturnType<typeof membershipClient>;
  identity: IdentityKey & { id: ProviderId };
  /** This machine's provider, whose links the sessions leave from. */
  self?: ProviderAddress;
}) {
  const jobs = new PeerJobClient({ key: identity, localLinks: self ? declaredLinks(self) : [] });
  function describe(id: ProviderId) {
    const view = registry.list().find(view => (view.state === "unreachable" ? view.id : view.capabilities.id) === id);
    const name = view?.state === "unreachable" ? view.name : view?.capabilities.name;
    return name && name !== id ? `${name} (${id})` : id;
  }

  function owner(cwd: string): { cwd: WorkspacePath; target: ProviderAddress; name: string } {
    const path = parseWorkspacePath(cwd);
    const claims = registry.owners();
    const name = path.ok ? cwd.split("/")[2] : undefined;
    const ownership = name === undefined ? undefined : claims.get(name);
    if (!path.ok || !ownership) {
      const listed = [...claims.keys()].sort().map(name => `/workspace/${name}`).join(", ");
      throw new Error(`${cwd} belongs to no workspace. Workspaces: ${listed || "(none)"}.`);
    }
    if (!ownership.ok) {
      const refusal = ownership.error;
      if (refusal.kind === "ambiguous-owner") {
        throw new Error(`Workspace ${name} is claimed by ${refusal.providers.map(describe).join(", ")}. Restart the extra providers without --workspace ${name}=DIR.`);
      }
      throw new Error(`Workspace ${name} belongs to ${describe(refusal.provider)}, which is unavailable. ${refusal.why}`);
    }
    const target = registry.target(ownership.owner);
    if (!target) throw new Error(`Workspace ${name}'s owner ${describe(ownership.owner)} is unavailable.`);
    const view = registry.list().find(view => view.state === "ready" && view.capabilities.id === target.id);
    return { cwd: path.value, target, name: view?.state === "ready" ? view.capabilities.name : target.id };
  }

  async function run(cwd: string, command: string, args: readonly string[], options: {
    signal?: AbortSignal;
    onEvent?: (event: JobEvent) => void;
    cpus?: number;
    timeoutMs?: number;
    input?: ProcessJob["input"];
  } = {}) {
    const { signal, onEvent, cpus, timeoutMs, input } = options;
    signal?.throwIfAborted();
    const selected = owner(cwd);
    const { target } = selected;
    const refused = () => new Error(`${describe(target.id)} denied workspace commands. Run \`fabric approve ${identity.id} --workspace-commands\` on ${selected.name}.`);
    let token;
    try { token = await client.grant(target.id, "workspace-commands"); }
    catch (error) {
      if (error instanceof MembershipHttpError && error.status === 403) throw refused();
      throw error;
    }
    const job: ProcessJob = {
      isolation: "process", where: { kind: "workspace", cwd: selected.cwd }, command, args,
      ...(input !== undefined && { input }), ...(cpus !== undefined && { cpus }), ...(timeoutMs !== undefined && { timeoutMs }),
    };
    try {
      return await jobs.runWorkspace(target, token, job, { ...(signal && { signal }), ...(onEvent && { onEvent }) });
    } catch (error) {
      if (error instanceof WorkspaceClientError && error.status === 403 &&
          error.message === "This provider has not approved the member for workspace commands") throw refused();
      throw error;
    }
  }

  return { owner, run };
}
