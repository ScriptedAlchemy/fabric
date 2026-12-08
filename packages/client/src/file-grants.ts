import { filesystemChunkBytes, parseExportName, parseMountGrant, parseProviderId } from "@fabric/contract";
import type { ExportName, JobId, MountGrant, ProviderId } from "@fabric/contract";
import { membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import type { LinkInterface } from "@fabric/contract/transports";
import { openPinnedConnection, pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { untilAbort } from "./abort.ts";
import { bufferedFilesystemResponse } from "./filesystem-client.ts";
import type { FilesystemFetch } from "./filesystem-client.ts";

function headerRecord(headers: HeadersInit | undefined) {
  if (headers === undefined) return {};
  if (headers instanceof Headers || Array.isArray(headers)) return Object.fromEntries(new Headers(headers));
  return headers;
}

function refusal(document: unknown, status: number | undefined) {
  const error = document !== null && typeof document === "object" && "error" in document ? document.error : undefined;
  return new Error(typeof error === "string" ? error : `The exporter answered HTTP ${status ?? 0}`);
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
  const document = membershipWire.document(await readMembershipBody(response, membershipBodyLimit));
  if (response.statusCode !== 200) throw refusal(document, response.statusCode);
  if (document === null || typeof document !== "object" || !("exports" in document) || !Array.isArray(document.exports)) {
    throw new Error("The exporter returned an unreadable export list");
  }
  return document.exports.flatMap(item => {
    if (item === null || typeof item !== "object" || !("name" in item) || !("mode" in item)) return [];
    const name = parseExportName(item.name);
    if (!name.ok || (item.mode !== "ro" && item.mode !== "rw")) return [];
    return [{ name: name.value, mode: item.mode, allow: "allow" in item ? parseAudience(item.allow) : undefined }];
  });
}

export async function requestFileGrant(target: ProviderAddress, key: IdentityKey, request: {
  readonly export: ExportName;
  readonly audience: ProviderId;
  readonly job: JobId;
  readonly mode: "ro" | "rw";
}, signal?: AbortSignal) {
  const response = await pinnedRequest(target, "/v1/files/grants", {
    signal: signal && AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
  }, key);
  const document = membershipWire.document(await readMembershipBody(response, membershipBodyLimit));
  if (response.statusCode !== 200) throw refusal(document, response.statusCode);
  const grant = parseMountGrant(document);
  if (!grant.ok) throw new Error(grant.error.message);
  return grant.value;
}

/** Fetch over a mount-owned HTTP connection that presents this provider's TLS key. */
export function memberFetch(target: ProviderAddress, key: IdentityKey, onConnect?: (local: string, peer: string) => void, localLinks?: readonly LinkInterface[]) {
  const lifetime = new AbortController();
  let connection: Awaited<ReturnType<typeof openPinnedConnection>> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const disconnect = () => {
    connection?.close();
    connection = undefined;
  };
  const fetch: FilesystemFetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== target.url) throw new Error("Unexpected mount grant origin");
    const body = init?.body;
    if (body !== undefined && typeof body !== "string" && !(body instanceof Uint8Array)) {
      throw new TypeError("A mount grant fetch sends JSON or a byte array");
    }
    const signal = AbortSignal.any([lifetime.signal, init?.signal ?? AbortSignal.timeout(4_000)]);
    return untilAbort(() => {
      // Release the next operation after this response is drained. A failed request is never sent again.
      const next = tail.then(async () => {
        signal.throwIfAborted();
        try {
          if (!connection || connection.closed) {
            connection = await openPinnedConnection(target, signal, key, localLinks);
            const { local, peer } = connection.addresses;
            if (local && peer) onConnect?.(local, peer);
          }
          const response = await connection.request(`${url.pathname}${url.search}`, {
            method: init?.method, headers: headerRecord(init?.headers), ...(body !== undefined && { body }), signal,
          });
          const bytes = await readMembershipBody(response, filesystemChunkBytes);
          if (response.headers.connection === "close") disconnect();
          const headers: Record<string, string> = {};
          for (const name of ["content-type", "content-length"]) {
            const value = response.headers[name];
            if (typeof value === "string") headers[name] = value;
          }
          return bufferedFilesystemResponse(bytes, response.statusCode ?? 500, headers);
        } catch (error) {
          disconnect();
          throw error;
        }
      });
      tail = next.catch(() => {});
      return next;
    }, signal);
  };
  return Object.assign(fetch, {
    close() {
      lifetime.abort();
      disconnect();
    },
  });
}

export type { MountGrant };
