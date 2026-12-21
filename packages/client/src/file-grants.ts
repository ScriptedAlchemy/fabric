import type { IncomingMessage } from "node:http";
import { parseExportName, parseExportSnapshot, parseMountGrant, parseProviderId } from "@fabric/contract";
import type { MountGrant, ProviderId } from "@fabric/contract";
import { membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";

async function exporterReply(response: IncomingMessage) {
  const body = readMembershipBody(response, membershipBodyLimit);
  if (response.statusCode === 200) return membershipWire.document(await body);
  // A disconnect while reading the explanation cannot undo an HTTP refusal.
  const document = await body.then(bytes => membershipWire.document(bytes), () => undefined);
  const error = document !== null && typeof document === "object" && "error" in document ? document.error : undefined;
  throw new Error(typeof error === "string" ? error : `The exporter answered HTTP ${response.statusCode ?? 0}`);
}

function parseAudience(allow: unknown): "enrolled" | ProviderId[] | undefined {
  if (allow === null || typeof allow !== "object" || !("kind" in allow)) return undefined;
  if (allow.kind === "enrolled") return "enrolled";
  if (allow.kind !== "providers" || !("ids" in allow) || !Array.isArray(allow.ids)) return undefined;
  const ids = allow.ids.flatMap(id => {
    const parsed = parseProviderId(id);
    return parsed.ok ? [parsed.value] : [];
  });
  return ids.length === allow.ids.length ? ids : undefined;
}

export async function listFileExports(target: ProviderAddress, key: IdentityKey, signal?: AbortSignal) {
  const response = await pinnedRequest(target, "/v1/files/exports", { signal: signal && AbortSignal.any([signal, AbortSignal.timeout(4_000)]) }, key);
  const document = await exporterReply(response);
  if (document === null || typeof document !== "object" || !("exports" in document) || !Array.isArray(document.exports)) {
    throw new Error("The exporter returned an unreadable export list");
  }
  return document.exports.flatMap(item => {
    if (item === null || typeof item !== "object" || !("name" in item) || !("mode" in item)) return [];
    const name = parseExportName(item.name);
    if (!name.ok || (item.mode !== "ro" && item.mode !== "rw")) return [];
    const snapshot = "snapshot" in item ? parseExportSnapshot(item.snapshot) : undefined;
    if (snapshot && (!snapshot.ok || item.mode !== "ro")) throw new Error("The exporter returned an unreadable snapshot ID");
    return [{ name: name.value, mode: item.mode, allow: "allow" in item ? parseAudience(item.allow) : undefined, snapshot: snapshot?.value }];
  });
}

export async function requestFileGrant(target: ProviderAddress, key: IdentityKey, request: {
  readonly audience: ProviderId;
} & Pick<MountGrant, "export" | "job" | "mode" | "snapshot">, signal?: AbortSignal) {
  const response = await pinnedRequest(target, "/v1/files/grants", {
    signal: signal && AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
  }, key);
  const document = await exporterReply(response);
  const grant = parseMountGrant(document);
  if (!grant.ok) throw new Error(grant.error.message);
  if (grant.value.snapshot !== request.snapshot || grant.value.export !== request.export || grant.value.mode !== request.mode ||
      grant.value.job !== request.job || grant.value.exporter !== target.id) throw new Error("The exporter returned a grant for a different mount");
  return grant.value;
}

export type { MountGrant };
