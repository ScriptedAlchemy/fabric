import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";
import { parseExportName, parseJobId, parseMountGrant, parseProviderId } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import type { ExportName, JobId, MountGrant, ProviderId } from "@fabric/contract";
import { tlsPeerId } from "@fabric/contract/membership-tls";
import { createFilesystemServer, filesystemAccessError } from "./filesystem-provider.ts";
import type { FilesystemAccess } from "./filesystem-provider.ts";
import { MembershipError } from "./membership-store.ts";

export const fileRefusals = ["unknown export", "expired grant", "wrong mode", "wrong recipient", "revoked member"] as const;
export type FileRefusal = (typeof fileRefusals)[number];

export type ExportAudience = { readonly kind: "enrolled" } | { readonly kind: "providers"; readonly ids: readonly ProviderId[] };

export interface FilePublication {
  readonly name: ExportName;
  readonly directory: string;
  readonly mode: "ro" | "rw";
  readonly allow: ExportAudience;
  readonly ttlMs: number;
}

export interface PublishedExport {
  readonly name: ExportName;
  readonly directory: string;
  readonly mode: "ro" | "rw";
  readonly allow: ExportAudience;
  readonly ttlMs: number;
  readonly exporter: ProviderId;
  readonly url: string;
}

const maxGrantTtlMs = 24 * 60 * 60 * 1000;
const refusalStatus: Record<FileRefusal, number> = {
  "unknown export": 404,
  "expired grant": 403,
  "wrong mode": 403,
  "wrong recipient": 403,
  "revoked member": 403,
};

function hash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function record(value: unknown, fields: readonly string[]) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected an export document");
  const entries = Object.keys(value);
  for (const field of fields) if (!entries.includes(field)) throw new TypeError(`Missing export field ${field}`);
  for (const field of entries) if (!fields.includes(field)) throw new TypeError(`Unexpected export field ${field}`);
  return value as Record<string, unknown>;
}

function modeOf(value: unknown): "ro" | "rw" {
  if (value !== "ro" && value !== "rw") throw new TypeError("Export mode must be ro or rw");
  return value;
}

export function parseFilePublication(value: unknown): FilePublication {
  const document = record(value, ["name", "directory", "mode", "allow", "ttlMs"]);
  const name = parseExportName(document.name);
  if (!name.ok) throw new TypeError(name.error.message);
  if (typeof document.directory !== "string" || !document.directory.startsWith("/")) throw new TypeError("Export a directory by its absolute path");
  const mode = modeOf(document.mode);
  let allow: ExportAudience;
  if (document.allow === "enrolled") allow = { kind: "enrolled" };
  else if (Array.isArray(document.allow) && document.allow.length > 0) {
    const ids = document.allow.map(item => {
      const id = parseProviderId(item);
      if (!id.ok) throw new TypeError(id.error.message);
      return id.value;
    });
    if (new Set(ids).size !== ids.length) throw new TypeError("Export recipients must be unique");
    allow = { kind: "providers", ids };
  } else throw new TypeError("allow must be \"enrolled\" or a list of provider ids");
  if (typeof document.ttlMs !== "number" || !Number.isSafeInteger(document.ttlMs) || document.ttlMs < 1 || document.ttlMs > maxGrantTtlMs) {
    throw new TypeError("ttlMs must be a positive duration of at most 24 hours");
  }
  return { name: name.value, directory: document.directory, mode, allow, ttlMs: document.ttlMs };
}

function parseGrantRequest(value: unknown) {
  const document = record(value, ["export", "audience", "job", "mode"]);
  const name = parseExportName(document.export);
  if (!name.ok) throw new TypeError(name.error.message);
  const audience = parseProviderId(document.audience);
  if (!audience.ok) throw new TypeError(audience.error.message);
  const job = parseJobId(document.job);
  if (!job.ok) throw new TypeError(job.error.message);
  return { export: name.value, audience: audience.value, job: job.value, mode: modeOf(document.mode) };
}

export function fileGrantDecision(input: {
  readonly caller: ProviderId;
  readonly audience: ProviderId;
  readonly mode: "ro" | "rw";
  readonly published: Pick<FilePublication, "mode" | "allow"> | undefined;
  readonly accepted: ReadonlySet<ProviderId>;
}): FileRefusal | undefined {
  if (!input.accepted.has(input.caller)) return "revoked member";
  if (!input.published) return "unknown export";
  if (input.mode === "rw" && input.published.mode === "ro") return "wrong mode";
  if (!input.accepted.has(input.audience)) return "revoked member";
  if (input.published.allow.kind === "providers" && !input.published.allow.ids.includes(input.audience)) return "wrong recipient";
  return undefined;
}

interface Issued {
  readonly export: ExportName;
  readonly job: JobId;
  readonly mode: "ro" | "rw";
  readonly audience: ProviderId;
  readonly expiresAt: number;
}

function json(response: ServerResponse, status: number, body: unknown) {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export function createFileExports(options: {
  readonly exporter: ProviderId;
  origin(): string;
  accepted(): Promise<ReadonlySet<ProviderId>>;
}) {
  type LiveExport = FilePublication & {
    readonly url: string;
    handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void>;
    close(): Promise<void>;
  };
  const published = new Map<ExportName, LiveExport>();
  const publishing = new Map<ExportName, Promise<PublishedExport>>();
  const retiring = new Set<Promise<void>>();
  const grants = new Map<string, Issued>();
  const holders = new Map<ExportName, ServerResponse>();
  const tlsIdentities = new WeakMap<TLSSocket, ProviderId>();
  let closing = false;

  function peer({ socket }: IncomingMessage) {
    if (!(socket instanceof TLSSocket)) return undefined;
    if (socket.getProtocol() !== "TLSv1.3") return tlsPeerId(socket);
    const known = tlsIdentities.get(socket);
    if (known) return known;
    const id = tlsPeerId(socket);
    if (id) tlsIdentities.set(socket, id);
    return id;
  }

  function forgetExpired(now: number) {
    for (const [scope, grant] of grants) if (grant.expiresAt <= now) grants.delete(scope);
  }

  async function authorize(name: ExportName, request: IncomingMessage): Promise<FilesystemAccess> {
    const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? "")?.[1];
    const scope = token === undefined ? undefined : hash(token);
    const grant = scope === undefined ? undefined : grants.get(scope);
    const entry = published.get(name);
    if (!entry) throw filesystemAccessError(404, "unknown export");
    if (!grant || grant.export !== name) throw filesystemAccessError(401, "A valid mount grant and job credential are required");
    if (grant.expiresAt <= Date.now()) throw filesystemAccessError(403, "expired grant");
    if (peer(request) !== grant.audience) throw filesystemAccessError(403, "wrong recipient");
    if (!(await options.accepted()).has(grant.audience)) throw filesystemAccessError(403, "revoked member");
    return { scope: scope!, mode: grant.mode, expiresAt: grant.expiresAt };
  }

  return {
    list() {
      return [...published.values()].map(entry => ({ name: entry.name, mode: entry.mode, allow: entry.allow }));
    },

    async publish(value: unknown, hold?: ServerResponse): Promise<PublishedExport> {
      if (closing) throw new MembershipError(503, "The file exports are shutting down");
      const parsed = parseFilePublication(value);
      const publication: FilePublication = parsed.allow.kind === "enrolled" ? parsed
        : { ...parsed, allow: { kind: "providers", ids: [...new Set([options.exporter, ...parsed.allow.ids])] } };
      if (published.has(publication.name) || publishing.has(publication.name)) {
        throw new MembershipError(409, `Export ${publication.name} is already published`);
      }
      // Reserve the name before filesystem initialization yields to another publication or shutdown.
      const pending = Promise.resolve().then(async () => {
        if (closing) throw new MembershipError(503, "The file exports are shutting down");
        const url = new URL(`/v1/files/${publication.name}/`, options.origin()).href;
        const server = await createFilesystemServer({
          root: publication.directory,
          access: {
            route: `/v1/files/${publication.name}/v1/filesystem`,
            authorize: request => authorize(publication.name, request),
          },
        });
        if (closing) {
          await server[Symbol.asyncDispose]();
          throw new MembershipError(503, "The file exports are shutting down");
        }
        const entry: LiveExport = {
          ...publication, url,
          handleRequest: async (incoming, outgoing) => { await server.handleRequest(incoming, outgoing); },
          close: () => server[Symbol.asyncDispose](),
        };
        published.set(publication.name, entry);
        if (hold) holders.set(publication.name, hold);
        return {
          name: entry.name, directory: entry.directory, mode: entry.mode, allow: entry.allow,
          ttlMs: entry.ttlMs, exporter: options.exporter, url,
        };
      });
      publishing.set(publication.name, pending);
      try { return await pending; }
      finally { publishing.delete(publication.name); }
    },

    unpublish(name: string) {
      const parsed = parseExportName(name);
      if (!parsed.ok || !published.has(parsed.value)) return false;
      const entry = published.get(parsed.value)!;
      published.delete(parsed.value);
      for (const [scope, grant] of grants) if (grant.export === parsed.value) grants.delete(scope);
      const held = holders.get(parsed.value);
      holders.delete(parsed.value);
      held?.end();
      const closed = entry.close().catch(() => {});
      retiring.add(closed);
      void closed.then(() => retiring.delete(closed));
      return true;
    },

    async close() {
      closing = true;
      const names = [...published.keys()];
      for (const name of names) this.unpublish(name);
      await Promise.allSettled(publishing.values());
      await Promise.all(retiring);
    },

    async route(request: IncomingMessage, response: ServerResponse, pathname: string) {
      try {
        if (request.method === "GET" && pathname === "/v1/files/exports") {
          const caller = peer(request);
          if (!caller || !(await options.accepted()).has(caller)) {
            json(response, refusalStatus["revoked member"], { error: "revoked member" });
            return true;
          }
          json(response, 200, { exports: this.list() });
          return true;
        }
        if (pathname === "/v1/files/grants") {
          if (request.method !== "POST") {
            json(response, 405, { error: "Expected POST" });
            return true;
          }
          const caller = peer(request);
          if (!caller) {
            json(response, refusalStatus["revoked member"], { error: "revoked member" });
            return true;
          }
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          let asked;
          try { asked = parseGrantRequest(membershipWire.document(Buffer.concat(chunks))); }
          catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : "Invalid grant request" });
            return true;
          }
          const entry = published.get(asked.export);
          const refusal = fileGrantDecision({
            caller, audience: asked.audience, mode: asked.mode, published: entry, accepted: await options.accepted(),
          });
          if (refusal || !entry) {
            const reason = refusal ?? "unknown export";
            json(response, refusalStatus[reason], { error: reason });
            return true;
          }
          const now = Date.now();
          forgetExpired(now);
          const token = randomBytes(32).toString("hex");
          const expiresAt = now + entry.ttlMs;
          const grant = parseMountGrant({
            export: entry.name, mode: asked.mode, job: asked.job, exporter: options.exporter, url: entry.url, token, expiresAt,
          });
          if (!grant.ok) throw new TypeError(grant.error.message);
          grants.set(hash(token), { export: entry.name, job: asked.job, mode: asked.mode, audience: asked.audience, expiresAt });
          json(response, 200, grant.value satisfies MountGrant);
          return true;
        }
        const mounted = /^\/v1\/files\/([^/]+)\/v1\/filesystem$/.exec(pathname);
        const name = mounted?.[1] === undefined ? undefined : parseExportName(decodeURIComponent(mounted[1]));
        const entry = name?.ok ? published.get(name.value) : undefined;
        if (!mounted) return false;
        if (!entry) {
          json(response, refusalStatus["unknown export"], { error: "unknown export" });
          return true;
        }
        await entry.handleRequest(request, response);
        return true;
      } catch (error) {
        if (response.headersSent || response.destroyed) return true;
        const reason = error instanceof Error ? error.message : "The export failed";
        json(response, error instanceof MembershipError ? error.status : 500, { error: reason });
        return true;
      }
    },
  };
}
