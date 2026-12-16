import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { MAX_JSON_BYTES, parseArtifactManifestJson, parsePublishedReleases } from "@fabric/contract";
import type { ProviderId } from "@fabric/contract";
import { encodePeerArtifact, peerBulkBytes, peerOperation, parsePeerArtifactRequest } from "@fabric/contract/peer";
import type { PeerSession } from "@fabric/peer";
import type { PeerCommandHeader, PeerReply } from "@fabric/peer/frames";
import { MembershipLeases } from "@fabric/peer/lease";
import type { MembershipLease } from "@fabric/peer/lease";

const manifestName = "artifact-manifest.json";
const readOnly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type Publication = { directory: string; files: ReadonlyMap<string, number> };
type Binding = {
  stop: AbortController;
  unretain: () => void;
  opening?: Promise<PeerReply>;
  file?: FileHandle;
  lease?: MembershipLease;
  handle?: number;
  closing?: Promise<void>;
};
type Streams = { nextHandle: number; bindings: Map<number, Binding> };

async function openPublishedFile(directory: string, path: string) {
  const filename = join(directory, path);
  if (await realpath(filename) !== filename) throw new Error("Published artifact resolves through a symbolic link");
  const file = await open(filename, readOnly);
  try {
    const info = await file.stat();
    if (!info.isFile() || !Number.isSafeInteger(info.size)) throw new Error("Published artifact is not a regular file");
    return { file, bytes: info.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function publishPeerReleases(directories: readonly string[],
  liveMembers: (signal: AbortSignal) => ReadonlySet<ProviderId> | Promise<ReadonlySet<ProviderId>>) {
  const publications = new Map<string, Publication>();
  const publishedReleases = [];
  const sessions = new WeakMap<PeerSession, Streams>();
  const leases = new MembershipLeases(liveMembers);
  for (const path of directories) {
    const directory = await realpath(path);
    const { file, bytes } = await openPublishedFile(directory, manifestName);
    const body = await (async () => {
      try {
        if (bytes > MAX_JSON_BYTES) throw new Error("Published artifact manifest exceeds its size limit");
        const body = Buffer.allocUnsafe(bytes);
        const { bytesRead } = await file.read(body, 0, bytes, 0);
        if (bytesRead !== bytes) throw new Error("Published artifact manifest changed while opening");
        return body;
      } finally {
        await file.close();
      }
    })();
    const manifest = parseArtifactManifestJson(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!manifest.ok) throw new TypeError(`${path}: ${manifest.error.message}`);
    const digest = createHash("sha256").update(body).digest("hex");
    if (publications.has(digest)) throw new Error(`Release ${digest} is published twice`);
    publications.set(digest, { directory, files: new Map([...manifest.value.files.map(file => [file.path, file.bytes] as const),
      [manifestName, bytes]]) });
    publishedReleases.push({
      publisher: manifest.value.publisher,
      artifactManifest: digest,
      capabilities: manifest.value.capabilities,
    });
  }
  const advertised = parsePublishedReleases(publishedReleases);
  if (!advertised.ok) throw new Error(advertised.error.message);

  function retire(session: PeerSession, state: Streams, stream: number, binding: Binding) {
    return binding.closing ??= Promise.resolve().then(async () => {
      binding.stop.abort();
      binding.lease?.close();
      await binding.opening?.catch(() => {});
      try {
        await binding.file?.close();
        if (binding.handle && session.native && !session.frames.signal.aborted) {
          await session.native.retire(stream, binding.handle);
        }
      } finally {
        state.bindings.delete(stream);
        binding.unretain();
      }
    });
  }

  async function bind(session: PeerSession, frame: PeerCommandHeader, body: Buffer, binding: Binding, state: Streams, signal: AbortSignal) {
    const asked = parsePeerArtifactRequest(body);
    if (!asked.ok || frame.handle || frame.offset !== 0n || frame.requested) throw new Error("Invalid release artifact request");
    const publication = publications.get(asked.value.release);
    const bytes = publication?.files.get(asked.value.path);
    if (!publication || bytes === undefined) throw new Error("Release file is not published");
    const stop = AbortSignal.any([binding.stop.signal, signal]);
    const lease = await leases.bind(session.peer, binding.stop.signal, deadline => {
      if (binding.handle) session.native?.renew(binding.handle, deadline);
    });
    binding.lease = lease;
    lease.signal.addEventListener("abort", () => {
      void retire(session, state, frame.stream, binding).catch(error => session.frames.close(error));
    }, { once: true });
    stop.throwIfAborted();
    const opened = await openPublishedFile(publication.directory, asked.value.path);
    binding.file = opened.file;
    stop.throwIfAborted();
    lease.check();
    if (opened.bytes !== bytes) throw new Error("Published release file changed size");
    const native = session.native;
    if (native) {
      binding.handle = native.register(1, frame.stream, opened.file.fd, false, lease.deadline, false);
      await opened.file.close();
      delete binding.file;
    } else {
      if (state.nextHandle >= 0xffffffff) throw new Error("Peer exhausted its artifact handles");
      binding.handle = ++state.nextHandle;
    }
    return { body: encodePeerArtifact(binding.handle, bytes) };
  }

  function owns(session: PeerSession, stream: number) {
    return sessions.get(session)?.bindings.has(stream) ?? false;
  }

  async function handle(session: PeerSession, frame: PeerCommandHeader, body: Buffer, signal: AbortSignal): Promise<PeerReply> {
    const { stream, operation } = frame;
    let state = sessions.get(session);
    if (!state) {
      const created: Streams = { nextHandle: 0, bindings: new Map() };
      state = created;
      sessions.set(session, state);
      session.frames.signal.addEventListener("abort", () => {
        for (const [stream, binding] of created.bindings) void retire(session, created, stream, binding).catch(() => {});
      }, { once: true });
    }
    const current = state.bindings.get(stream);
    try {
      if (operation === peerOperation.artifactOpen) {
        if (current || state.bindings.size >= 32) throw new Error("No peer artifact stream available");
        const binding: Binding = { stop: new AbortController(), unretain: session.frames.retain() };
        state.bindings.set(stream, binding);
        binding.opening = bind(session, frame, body, binding, state, signal);
        try { return await binding.opening; }
        catch (error) {
          await retire(session, state, stream, binding);
          throw error;
        }
      }
      if (operation === peerOperation.reset || operation === peerOperation.artifactClose) {
        if (operation === peerOperation.artifactClose && (body.length || frame.handle || frame.offset !== 0n || frame.requested)) {
          throw new Error("Invalid release artifact close");
        }
        if (current) await retire(session, state, stream, current);
        return {};
      }
      if (session.native || operation !== peerOperation.read || !current?.file || !current.lease || current.closing ||
          frame.handle !== current.handle || frame.offset > BigInt(Number.MAX_SAFE_INTEGER - peerBulkBytes) ||
          frame.requested !== peerBulkBytes || body.length) throw new Error("Invalid release artifact read");
      signal.throwIfAborted();
      current.lease.admit(session.admissions);
      const bytes = Buffer.allocUnsafe(peerBulkBytes);
      const { bytesRead } = await current.file.read(bytes, 0, bytes.length, Number(frame.offset));
      return { body: bytes.subarray(0, bytesRead) };
    } catch {
      return { error: 1 };
    }
  }

  return { handle, owns, publishedReleases: advertised.value, close: () => leases.close() };
}
