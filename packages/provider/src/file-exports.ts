import { createHash, randomBytes, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, relative, sep } from "node:path";
import { TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { getSystemErrorName } from "node:util";
import { parseExportName, parseExportSnapshot, parseJobId, parseMountGrant, parseProviderId } from "@fabric/contract";
import { decodeJsonText } from "@fabric/contract";
import { decodePeerPath, encodePeerFilesystemPage, encodePeerPathResult, isPeerFilesystemPageRelease, isMountNameChange, isPeerPathOperation, mountPathCacheMs, mountRecalls, peerBulkBytes, peerFileErrors, peerFilesystemPageBytes, peerOperation, peerSmallBytes } from "@fabric/contract/peer";
import { errorMessage, field } from "@fabric/contract/wire";
import type { PeerSession } from "@fabric/peer";
import type { NativeFileLocks } from "@fabric/peer/native";
import type { PeerCommandHeader, PeerReply } from "@fabric/peer/frames";
import { MembershipLeases } from "@fabric/peer/lease";
import type { LeaseAdmissions, MembershipLease } from "@fabric/peer/lease";
import { maxGrantTtlMs, membershipBodyLimit, membershipWire } from "@fabric/contract/membership";
import type { ExportName, ExportSnapshotId, JobId, MountGrant, ProviderId } from "@fabric/contract";
import { tlsPeerId } from "@fabric/contract/membership-tls";
import { createExportFileTables } from "./file-locks.ts";
import { createFilesystemOperations, filesystemAccessError, filesystemFailure } from "./filesystem-provider.ts";
import type { FilesystemAccess } from "./filesystem-provider.ts";
import { MembershipError } from "./membership-store.ts";
import { FileGrantStore } from "./file-grant-store.ts";
import { openExportSnapshots } from "./export-snapshot.ts";

/** Keep the request readable on refusal so the route can send its 413 before closing the connection. */
export async function readFileGrantBody(request: IncomingMessage, maxBytes = membershipBodyLimit) {
  const tooLarge = () => new MembershipError(413, "File grant request exceeds the size limit");
  if (Number(request.headers["content-length"]) > maxBytes) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected binary file grant data");
    size += chunk.byteLength;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export const fileRefusals = ["unknown export", "wrong mode", "wrong recipient", "revoked member", "wrong snapshot"] as const;
export type FileRefusal = (typeof fileRefusals)[number];

export type ExportAudience = { readonly kind: "enrolled" } | { readonly kind: "providers"; readonly ids: readonly ProviderId[] };

export interface FilePublication {
  readonly name: ExportName;
  readonly directory: string;
  readonly mode: "ro" | "rw";
  readonly allow: ExportAudience;
  readonly ttlMs: number;
  readonly snapshot?: true;
}

export interface PublishedExport {
  readonly name: ExportName;
  readonly directory: string;
  readonly mode: "ro" | "rw";
  readonly allow: ExportAudience;
  readonly ttlMs: number;
  readonly exporter: ProviderId;
  readonly url: string;
  readonly snapshot?: ExportSnapshotId;
}

const refusalStatus: Record<FileRefusal, number> = {
  "unknown export": 404,
  "wrong snapshot": 409,
  "wrong mode": 403,
  "wrong recipient": 403,
  "revoked member": 403,
};

function hash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function record(value: unknown, fields: readonly string[], optional: readonly string[]) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected an export document");
  const entries = Object.keys(value);
  for (const field of fields) if (!entries.includes(field)) throw new TypeError(`Missing export field ${field}`);
  for (const field of entries) if (!fields.includes(field) && !optional.includes(field)) throw new TypeError(`Unexpected export field ${field}`);
  return value as Record<string, unknown>;
}

function modeOf(value: unknown): "ro" | "rw" {
  if (value !== "ro" && value !== "rw") throw new TypeError("Export mode must be ro or rw");
  return value;
}

export function parseFilePublication(value: unknown): FilePublication {
  const document = record(value, ["name", "directory", "mode", "allow", "ttlMs"], ["snapshot"]);
  const name = parseExportName(document.name);
  if (!name.ok) throw new TypeError(name.error.message);
  if (typeof document.directory !== "string" || !document.directory.startsWith("/")) throw new TypeError("Export a directory by its absolute path");
  const mode = modeOf(document.mode);
  const snapshot = Object.hasOwn(document, "snapshot");
  if (snapshot && document.snapshot !== true) throw new TypeError("Expected snapshot to be true");
  if (snapshot && mode !== "ro") throw new TypeError("Snapshot exports are read-only");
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
  return { name: name.value, directory: document.directory, mode, allow, ttlMs: document.ttlMs,
    ...(snapshot && { snapshot: true }) };
}

function parseGrantRequest(value: unknown) {
  const document = record(value, ["export", "audience", "job", "mode"], ["snapshot"]);
  const name = parseExportName(document.export);
  if (!name.ok) throw new TypeError(name.error.message);
  const audience = parseProviderId(document.audience);
  if (!audience.ok) throw new TypeError(audience.error.message);
  const job = parseJobId(document.job);
  if (!job.ok) throw new TypeError(job.error.message);
  let snapshot: ExportSnapshotId | undefined;
  if (Object.hasOwn(document, "snapshot")) {
    const parsed = parseExportSnapshot(document.snapshot);
    if (!parsed.ok) throw new TypeError(parsed.error.message);
    snapshot = parsed.value;
  }
  return { export: name.value, audience: audience.value, job: job.value, mode: modeOf(document.mode), snapshot };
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

const codedError = (message: string, code: string) => Object.assign(new Error(message), { code });

/**
 * How long closing a job's own-provider mount waits for filesystem calls still running before it returns, so a call
 * that never returns cannot hold the job's slot and RAM after its VM is gone. The 9p server answers such a call with
 * ETIMEDOUT after the same 30 seconds.
 */
export const mountTeardownMs = 30_000;

/** How long a mount waits for a fresh membership view after its lease lapses, one peer keepalive interval. */
const mountLapseNs = 15_000_000_000n;

export async function createFileExports(options: {
  readonly exporter: ProviderId;
  readonly home: string;
  origin(): string;
  liveMembers(signal?: AbortSignal): Promise<ReadonlySet<ProviderId>>;
  log?(message: string): void;
  signal?: AbortSignal;
  readonly nativeLocks?: NativeFileLocks | undefined;
}) {
  const snapshots = await openExportSnapshots(options.home);
  const tables = createExportFileTables(options.nativeLocks);
  type LiveExport = PublishedExport & {
    readonly url: string;
    readonly hold: ServerResponse | undefined;
    readonly publicationId: string | undefined;
    readonly source: string;
    execute: Awaited<ReturnType<typeof createFilesystemOperations>>["execute"];
    closeScope: Awaited<ReturnType<typeof createFilesystemOperations>>["closeScope"];
    openRoot: Awaited<ReturnType<typeof createFilesystemOperations>>["openRoot"];
    close(): Promise<void>;
    releaseFailure?: { reason: unknown };
  };
  type Retirement = { readonly entry: LiveExport; readonly drained: Promise<void> };
  const published = new Map<ExportName, LiveExport>();
  const publishing = new Map<ExportName, { result: Promise<PublishedExport>; publicationId: string | undefined }>();
  const retiring = new Map<ExportName, Retirement>();
  const contains = (parent: string, path: string) => {
    const suffix = relative(parent, path);
    return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
  };
  const grants = new FileGrantStore<Issued>();
  const tlsIdentities = new WeakMap<TLSSocket, ProviderId>();
  const leases = new MembershipLeases(options.liveMembers);
  type MountScope = {
    readonly scope: string;
    readonly stop: AbortController;
    readonly pending: Set<Promise<unknown>>;
    export?: LiveExport;
    lease?: MembershipLease;
    closing?: Promise<void>;
  };
  type Binding = MountScope & {
    readonly pages: Map<number, Uint8Array>;
    /** Whether the member remembers names and answers a recall. */
    readonly remembers: boolean;
    readonly owner: State;
    readonly endStream: () => void;
    endNative?: () => Promise<void>;
    access?: FilesystemAccess;
    admit?: () => Promise<void> | undefined;
    /** Asks the member to forget the names it remembers for this mount. Absent while it remembers none. */
    recall?: () => Promise<void>;
  };
  type State = { lastStream: number; handle: number; ticket: number; pageCount: number; mounts: Map<number, Binding> };
  const sessions = new WeakMap<PeerSession, State>();
  const bindings = new Set<MountScope | Binding>();
  let closing = false;
  const shutdown = new AbortController();

  function peer({ socket }: IncomingMessage) {
    if (!(socket instanceof TLSSocket)) return undefined;
    if (socket.getProtocol() !== "TLSv1.3") return tlsPeerId(socket);
    const known = tlsIdentities.get(socket);
    if (known) return known;
    const id = tlsPeerId(socket);
    if (id) tlsIdentities.set(socket, id);
    return id;
  }

  /** Recalls still unanswered. One outlives its mount, because the member can use what it remembers until it expires. */
  const recalls = new Set<{ readonly scope: string; readonly source: string; readonly done: Promise<void> }>();
  const overlap = (a: string, b: string) => contains(a, b) || contains(b, a);

  /** Settles its entry in `recalls` once the member no longer uses a name it learned before this call. */
  function recall(binding: Binding) {
    const send = binding.recall;
    if (!send || !binding.export) return;
    delete binding.recall;
    const entry = { scope: binding.scope, source: binding.export.source, done: send().finally(() => { recalls.delete(entry); }) };
    recalls.add(entry);
  }

  function expectRecall(session: PeerSession, stream: number, binding: Binding) {
    binding.recall ??= async () => {
      if (session.frames.signal.aborted) return expired();
      const sent = session.frames.exchange({ operation: peerOperation.pathRecall, stream: session.frames.newStream(), handle: stream },
        session.frames.signal);
      // What a silent member remembers expires by itself.
      const timer = new AbortController();
      await Promise.race([sent.then(() => {}, () => expired(timer.signal)), expired(timer.signal)]);
      timer.abort();
    };
  }
  // The margin covers a timer that fires early and clocks that run at slightly different rates.
  const expired = (signal?: AbortSignal) =>
    delay(mountPathCacheMs + 50, undefined, { ref: false, ...(signal && { signal }) }).catch(() => {});

  /** Runs one operation, and acknowledges a change to names only when no other mount of the files still uses the old ones. */
  async function execute(entry: LiveExport, command: unknown, access: FilesystemAccess) {
    if (!isMountNameChange(field(command, "op"))) return entry.execute(command, access);
    try { return await entry.execute(command, access); }
    finally {
      for (const other of bindings) {
        if ("owner" in other && other.scope !== access.scope && other.export && overlap(other.export.source, entry.source)) recall(other);
      }
      await Promise.all([...recalls].filter(other => other.scope !== access.scope && overlap(other.source, entry.source))
        .map(other => other.done));
    }
  }

  /** Release a mount from a listener or failure path. Publication withdrawal reports any cleanup failure. */
  function abandon(binding: MountScope | Binding, reason?: unknown) {
    void release(binding, reason).catch(() => {});
  }

  function release(binding: MountScope | Binding, reason?: unknown) {
    if (binding.closing) return binding.closing;
    let leaseFailure: { reason: unknown } | undefined;
    const released = binding.closing = Promise.resolve().then(async () => {
      const remote = "owner" in binding ? binding : undefined;
      try {
        if (remote) {
          remote.owner.pageCount -= remote.pages.size;
          remote.pages.clear();
        }
        await Promise.allSettled(binding.pending);
        const results = await Promise.allSettled([
          binding.export?.closeScope(binding.scope),
          Promise.resolve().then(remote?.endNative),
        ]);
        const failed = results.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
        if (leaseFailure) throw leaseFailure.reason;
      } finally {
        bindings.delete(binding);
        remote?.endStream();
      }
    }).catch(error => {
      if (binding.export) binding.export.releaseFailure ??= { reason: error };
      throw error;
    });
    // Close the lease before returning so a native peer cannot admit another operation while JS drains.
    try { binding.lease?.close(reason instanceof Error ? reason : undefined); }
    catch (error) { leaseFailure = { reason: error }; }
    binding.stop.abort(reason);
    if ("owner" in binding) recall(binding);
    return released;
  }

  async function authorize(binding: MountScope | Binding, grant: MountGrant, recipient: ProviderId, renew: (deadline: bigint) => void,
    lapseLimitNs?: bigint) {
    const issued = grants.get(hash(grant.token));
    const entry = published.get(grant.export);
    if (!entry) throw filesystemAccessError(404, "unknown export");
    const invalid = () => filesystemAccessError(403, "Invalid grant for this export and job");
    if (grant.exporter !== options.exporter || grant.url !== entry.url || grant.snapshot !== entry.snapshot ||
        (issued && (issued.export !== grant.export || issued.job !== grant.job || issued.mode !== grant.mode || issued.expiresAt !== grant.expiresAt))) {
      throw invalid();
    }
    if (issued && issued.audience !== recipient) throw filesystemAccessError(403, "wrong recipient");
    function checkGrantDeadline() {
      if (grant.expiresAt > Date.now()) return;
      const message = `Mount grant for export ${grant.export} and job ${grant.job} expired at ${new Date(grant.expiresAt).toISOString()}`;
      (options.log ?? console.error)(message);
      throw filesystemAccessError(403, message);
    }
    checkGrantDeadline();
    if (!issued) throw invalid();
    binding.export = entry;
    const lease = await leases.bind(recipient, binding.stop.signal, renew, lapseLimitNs).catch(error => {
      throw filesystemAccessError(403, error instanceof Error ? error.message : "Mount membership unavailable");
    });
    binding.lease = lease;
    const check = (admissions?: LeaseAdmissions): Promise<void> | undefined => {
      if (closing || published.get(entry.name) !== entry) {
        throw filesystemAccessError(403, "The mount export was withdrawn");
      }
      const lapsed = lease.ready();
      if (lapsed) return lapsed.then(() => check(admissions));
      try {
        if (admissions) lease.admit(admissions);
        else lease.check();
      } catch (error) {
        throw filesystemAccessError(403, error instanceof Error ? error.message : "Mount lease ended");
      }
    };
    await check();
    checkGrantDeadline();
    lease.signal.addEventListener("abort", () => abandon(binding, lease.signal.reason), { once: true });
    const access = { scope: binding.scope, mode: issued.mode, check };
    return { entry, lease, check, access };
  }

  async function bind(session: PeerSession, stream: number, body: Buffer, state: State, binding: Binding) {
    const decoded = decodeJsonText(body.toString());
    const asked = decoded.ok ? parseMountGrant(decoded.value) : decoded;
    if (!asked.ok) throw filesystemAccessError(400, "Invalid mount grant");
    const native = session.native;
    let mounted = false;
    const { entry, lease, check, access } = await authorize(binding, asked.value, session.peer, deadline => {
      if (mounted) native?.renewMount(stream, deadline);
      // The native engine enforces the deadline itself and ends the mount there.
    }, native ? undefined : mountLapseNs);
    binding.admit = () => check(session.admissions);
    if (native) {
      const { descriptor, path } = await entry.openRoot();
      try {
        check();
        native.bindMount(stream, descriptor.fd, path, access.mode === "rw", lease.deadline);
        mounted = true;
        binding.endNative = () => native.retireMount(stream);
      } catch (error) {
        const errno = field(error, "errno");
        if (typeof errno === "number" && errno > 0) throw codedError(String(field(error, "message")), getSystemErrorName(-errno));
        throw error;
      } finally { await descriptor.close(); }
    }
    binding.access = { ...access,
      nextHandle() {
        if (state.handle >= 0xffffffff) throw new Error("Peer exhausted its file handles");
        return ++state.handle;
      },
      ...(native && { native: {
        register(fd, writable) {
          check();
          return native.register(1, stream, fd, writable, lease.deadline, false, true);
        },
        async use(handle, operation) {
          let descriptor: { fd: number; writable: boolean };
          for (;;) {
            check();
            try { descriptor = native.metadata(stream, handle, true); break; }
            catch (error) {
              const errno = field(error, "errno");
              if (errno === 9) throw codedError("Unknown or expired file handle", "EBADF");
              if (errno !== 11) throw error;
            }
            await delay(1);
          }
          try { return await operation(descriptor.fd, descriptor.writable); }
          finally { native.metadata(stream, handle, false); }
        },
      } }),
    };
  }

  function reply(value: unknown) {
    return Buffer.from(JSON.stringify({ result: value ?? null }, (_, field: unknown) => typeof field === "bigint" ? field.toString() : field));
  }

  function filesystemPage(binding: Binding, bytes: Uint8Array, ticket = 0) {
    const { owner, pages } = binding;
    if (bytes.byteLength > peerBulkBytes) throw filesystemAccessError(413, "Peer filesystem reply exceeds its size limit");
    if (bytes.byteLength <= peerFilesystemPageBytes) {
      if (ticket && pages.delete(ticket)) owner.pageCount--;
      return { body: encodePeerFilesystemPage(0, bytes) };
    }
    if (!ticket) {
      if (owner.pageCount >= 8 || owner.ticket >= 0xffffffff) throw filesystemAccessError(503, "Peer filesystem reply slots are full");
      ticket = ++owner.ticket;
      owner.pageCount++;
    }
    pages.set(ticket, bytes.subarray(peerFilesystemPageBytes));
    return { body: encodePeerFilesystemPage(ticket, bytes.subarray(0, peerFilesystemPageBytes)) };
  }

  async function handlePeer(session: PeerSession, frame: PeerCommandHeader, body: Buffer, signal: AbortSignal): Promise<PeerReply> {
    let state = sessions.get(session);
    if (!state) {
      const created: State = { lastStream: 0, handle: 0, ticket: 0, pageCount: 0, mounts: new Map() };
      state = created;
      sessions.set(session, created);
      session.frames.signal.addEventListener("abort", () => {
        for (const binding of created.mounts.values()) abandon(binding, session.frames.signal.reason);
      }, { once: true });
    }
    const { stream, operation } = frame;
    const pages = operation === peerOperation.path || operation === peerOperation.filesystem;
    let binding = state.mounts.get(stream);
    try {
      if (operation === peerOperation.filesystemPageRelease) {
        if (!isPeerFilesystemPageRelease(frame, body.byteLength)) return { error: peerFileErrors.indexOf("EINVAL") + 1 };
        // Releasing data grants no access and is safe after the lease expires or the mount retires.
        if (binding?.pages.delete(frame.handle)) state.pageCount--;
        return {};
      }
      if (operation === peerOperation.reset || operation === peerOperation.unmount) {
        if (binding) {
          // A member that unmounts has stopped using the mount. One that only reset a call has not.
          if (operation === peerOperation.unmount) delete binding.recall;
          await release(binding);
          state.mounts.delete(stream);
        }
        return { body: reply(null) };
      }
      if (operation === peerOperation.mount) {
        // Reset can arrive in the same read before this deferred handler creates its binding.
        signal.throwIfAborted();
        if (binding || stream <= state.lastStream || state.mounts.size >= 64 || closing) throw filesystemAccessError(403, "Invalid mount binding");
        state.lastStream = stream;
        binding = { scope: randomBytes(32).toString("hex"), stop: new AbortController(), pending: new Set(),
          pages: new Map(), remembers: frame.requested > 0, owner: state, endStream: session.frames.retain() };
        state.mounts.set(stream, binding);
        bindings.add(binding);
        const opening = bind(session, stream, body, state, binding);
        binding.pending.add(opening);
        try { await opening; binding.stop.signal.throwIfAborted(); }
        catch (error) { abandon(binding, error); state.mounts.delete(stream); throw error; }
        finally { binding.pending.delete(opening); }
        return { body: reply(binding.remembers ? mountRecalls : null) };
      }
      const entry = binding?.export;
      const access = binding?.access;
      if (!binding || !entry || !access) throw filesystemAccessError(403, "No active mount binding");
      const current = binding;
      if (pages) {
        if (frame.requested !== peerSmallBytes || frame.offset !== 0n || body.byteLength > peerSmallBytes) {
          throw filesystemAccessError(400, "Invalid peer filesystem frame");
        }
        if (frame.handle) {
          signal.throwIfAborted();
          const bytes = current.pages.get(frame.handle);
          if (!bytes || body.length) throw filesystemAccessError(400, "Unknown peer filesystem page");
          try { await current.admit?.(); }
          catch (error) {
            if (current.pages.delete(frame.handle)) state.pageCount--;
            throw error;
          }
          return filesystemPage(current, bytes, frame.handle);
        }
      }
      const run = (async () => {
        signal.throwIfAborted();
        if (operation === peerOperation.read || operation === peerOperation.write) {
          if (session.native || !frame.handle || frame.offset > BigInt(Number.MAX_SAFE_INTEGER - frame.requested) ||
              frame.requested > peerBulkBytes || (operation === peerOperation.read ? body.length !== 0 : body.length !== frame.requested)) {
            throw filesystemAccessError(400, "Invalid peer file data operation");
          }
          const handle = String(frame.handle);
          const offset = Number(frame.offset);
          await current.admit?.();
          return entry.execute(operation === peerOperation.read ? { op: "read", args: [handle, offset, frame.requested] }
            : { op: "write", args: [handle, offset, body] }, access);
        }
        if (operation === peerOperation.path) {
          let command;
          try { command = decodePeerPath(body); }
          catch (error) { throw codedError(String(error), "EINVAL"); }
          await current.admit?.();
          if (current.remembers && (command.op === "getattr" || command.op === "walk")) expectRecall(session, stream, current);
          return encodePeerPathResult(command.op, await entry.execute(command, access));
        }
        if (!pages) throw filesystemAccessError(400, "Invalid peer filesystem operation");
        const command = decodeJsonText(body.toString());
        if (!command.ok) throw filesystemAccessError(400, "Invalid peer filesystem command");
        const requested = field(command.value, "op");
        if (requested === "read" || requested === "write" || isPeerPathOperation(requested)) {
          throw filesystemAccessError(400, "Invalid peer filesystem command");
        }
        await current.admit?.();
        return execute(entry, command.value, access);
      })();
      current.pending.add(run);
      try {
        const value = await run;
        signal.throwIfAborted();
        current.stop.signal.throwIfAborted();
        if (pages) return filesystemPage(current, reply(value));
        return { body: Buffer.isBuffer(value) ? value : reply(value) };
      } finally { current.pending.delete(run); }
    } catch (error) {
      const failure = filesystemFailure(error);
      if (operation === peerOperation.read || operation === peerOperation.write) {
        const code = field(error, "code");
        return { error: Math.max(1, peerFileErrors.findIndex(value => value === code) + 1) };
      }
      return { body: pages ? encodePeerFilesystemPage(0, failure.body) : failure.body };
    }
  }

  function retire(name: string, expected?: ServerResponse | string): Retirement | undefined {
    const parsed = parseExportName(name);
    if (!parsed.ok) return;
    const key = parsed.value;
    const previous = retiring.get(key);
    const entry = previous?.entry ?? published.get(key);
    if (!entry) {
      if (typeof expected === "string" && publishing.get(key)?.publicationId === expected) {
        throw new MembershipError(409, `Export ${name} is still being published`);
      }
      return;
    }
    const owner = typeof expected === "string" ? entry.publicationId : entry.hold;
    if (expected !== undefined && owner !== expected) return;
    if (previous) return previous;

    const drain = Promise.withResolvers<void>();
    const retirement = { entry, drained: drain.promise };
    retiring.set(key, retirement);
    published.delete(key);
    for (const [token, grant] of grants) if (grant.export === key) grants.delete(token);
    const reason = new Error("The mount export was withdrawn");
    const mounts = [...bindings].filter(binding => binding.export === entry);
    const released = mounts.map(binding => release(binding, reason));
    void Promise.allSettled(released).then(async () => {
      await entry.close();
      if (entry.releaseFailure) throw entry.releaseFailure.reason;
    }).then(drain.resolve, error => {
      const message = errorMessage(error);
      drain.reject(new MembershipError(500, `Could not retire export ${name}: ${message}`));
    });
    // A failed drain leaves the name reserved and matching retries see the same failure.
    void drain.promise.then(() => retiring.delete(key), () => {});
    entry.hold?.end();
    return retirement;
  }

  return {
    handlePeer,
    async openLocal(grant: MountGrant, signal: AbortSignal) {
      signal.throwIfAborted();
      if (closing) throw filesystemAccessError(403, "The file exports are shutting down");
      const binding: MountScope = { scope: randomBytes(32).toString("hex"), stop: new AbortController(), pending: new Set() };
      bindings.add(binding);
      const abort = () => abandon(binding, signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const opening = authorize(binding, grant, options.exporter, () => {}, mountLapseNs);
      binding.pending.add(opening);
      try {
        const { entry, access } = await opening;
        signal.throwIfAborted();
        binding.stop.signal.throwIfAborted();
        return {
          async execute(command: unknown) {
            if (binding.closing) throw filesystemAccessError(403, "Mount is closed");
            const pending = execute(entry, command, access);
            binding.pending.add(pending);
            try { return await pending; }
            finally { binding.pending.delete(pending); }
          },
          /**
           * Settles when the mount has released its files, or after mountTeardownMs while a filesystem call is still
           * running. That call keeps the mount's open files until it returns, and then they close.
           */
          close() {
            signal.removeEventListener("abort", abort);
            const bound = Promise.withResolvers<void>();
            const timer = setTimeout(bound.resolve, mountTeardownMs);
            return Promise.race([release(binding), bound.promise]).finally(() => clearTimeout(timer));
          },
        };
      } catch (error) {
        signal.removeEventListener("abort", abort);
        abandon(binding, error);
        throw error;
      } finally {
        binding.pending.delete(opening);
      }
    },
    list() {
      return [...published.values()].map(({ name, mode, allow, snapshot }) => ({
        name, mode, allow, ...(snapshot && { snapshot }),
      }));
    },

    async publish(value: unknown, hold?: ServerResponse, publicationId?: string): Promise<PublishedExport> {
      if (closing) throw new MembershipError(503, "The file exports are shutting down");
      const parsed = parseFilePublication(value);
      const publication: FilePublication = parsed.allow.kind === "enrolled" ? parsed
        : { ...parsed, allow: { kind: "providers", ids: [...new Set([options.exporter, ...parsed.allow.ids])] } };
      if (retiring.has(publication.name)) {
        throw new MembershipError(409, `Export ${publication.name} is still being retired`);
      }
      if (published.has(publication.name) || publishing.has(publication.name)) {
        throw new MembershipError(409, `Export ${publication.name} is already published`);
      }
      // Reserve the name before filesystem initialization yields to another publication or shutdown.
      const pending = Promise.resolve().then(async () => {
        if (closing) throw new MembershipError(503, "The file exports are shutting down");
        const url = new URL(`/v1/files/${publication.name}/`, options.origin()).href;
        const { snapshot: seal, ...requested } = publication;
        const id = seal ? parseExportSnapshot(randomUUID()) : undefined;
        if (id && !id.ok) throw new Error(id.error.message);
        const source = await realpath(requested.directory);
        if (contains(snapshots.path, source) || contains(source, snapshots.path)) {
          throw new MembershipError(409, "Export directory overlaps private snapshot storage");
        }
        const stopped = new AbortController();
        const end = () => stopped.abort(new Error("The export publication ended"));
        if (hold?.destroyed) end();
        else hold?.once("close", end);
        const signal = AbortSignal.any([shutdown.signal, stopped.signal, ...(options.signal ? [options.signal] : [])]);
        const copy = await (id ? snapshots.copy(source, signal) : Promise.resolve(undefined)).finally(() => hold?.off("close", end));
        const description = { ...requested, exporter: options.exporter, url, ...(id && { snapshot: id.value }) };
        try {
          const server = await createFilesystemOperations(copy?.directory ?? source, tables);
          if (signal.aborted || hold?.destroyed) {
            await server.close();
            throw new MembershipError(503, "The export publication ended");
          }
          const entry: LiveExport = {
            ...description, execute: server.execute, closeScope: server.closeScope, openRoot: server.openRoot,
            hold, publicationId, source,
            async close() {
              try { await server.close(); }
              finally { await copy?.close(); }
            },
          };
          published.set(requested.name, entry);
          return description;
        } catch (error) {
          await copy?.close();
          throw error;
        }
      });
      publishing.set(publication.name, { result: pending, publicationId });
      try { return await pending; }
      finally { publishing.delete(publication.name); }
    },

    unpublish(name: string, expected?: ServerResponse | string) {
      return retire(name, expected) !== undefined;
    },

    async withdraw(name: string, publicationId?: string) {
      const retirement = retire(name, publicationId);
      if (!retirement) return false;
      await retirement.drained;
      return true;
    },

    async close() {
      closing = true;
      shutdown.abort(new Error("The file exports are shutting down"));
      grants.clear();
      for (const name of published.keys()) retire(name);
      leases.close();
      await Promise.allSettled([...publishing.values()].map(({ result }) => result));
      await Promise.allSettled([...retiring.values()].map(({ drained }) => drained));
      await Promise.all([...bindings].map(binding => release(binding)));
    },

    async route(request: IncomingMessage, response: ServerResponse, pathname: string) {
      try {
        if (request.method === "GET" && pathname === "/v1/files/exports") {
          const caller = peer(request);
          if (!caller || !(await options.liveMembers()).has(caller)) {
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
          if (!caller || !(await options.liveMembers()).has(caller)) {
            response.setHeader("connection", "close");
            json(response, refusalStatus["revoked member"], { error: "revoked member" });
            return true;
          }
          let asked;
          try { asked = parseGrantRequest(membershipWire.document(await readFileGrantBody(request))); }
          catch (error) {
            const status = error instanceof MembershipError ? error.status : 400;
            if (status === 413) response.setHeader("connection", "close");
            json(response, status, { error: error instanceof Error ? error.message : "Invalid grant request" });
            return true;
          }
          const entry = published.get(asked.export);
          const refusal = fileGrantDecision({
            caller, audience: asked.audience, mode: asked.mode, published: entry, accepted: await options.liveMembers(),
          }) ?? (entry?.snapshot !== asked.snapshot ? "wrong snapshot" : undefined);
          if (refusal || !entry || closing || published.get(asked.export) !== entry) {
            const reason = refusal ?? "unknown export";
            json(response, refusalStatus[reason], { error: reason });
            return true;
          }
          const now = Date.now();
          const token = randomBytes(32).toString("hex");
          const expiresAt = now + entry.ttlMs;
          const grant = parseMountGrant({
            export: entry.name, mode: asked.mode, job: asked.job, exporter: options.exporter, url: entry.url, token, expiresAt,
            ...(entry.snapshot && { snapshot: entry.snapshot }),
          });
          if (!grant.ok) throw new TypeError(grant.error.message);
          grants.set(hash(token), { export: entry.name, job: asked.job, mode: asked.mode, audience: asked.audience, expiresAt });
          json(response, 200, grant.value satisfies MountGrant);
          return true;
        }
        return false;
      } catch (error) {
        if (response.headersSent || response.destroyed) return true;
        const reason = error instanceof Error ? error.message : "The export failed";
        json(response, error instanceof MembershipError ? error.status : 500, { error: reason });
        return true;
      }
    },
  };
}
