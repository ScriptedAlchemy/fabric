// Guest and workspace jobs on pinned peer sessions. The submitter opens a stream with a job call; the provider
// answers admitted or refused, then sends the job's events, raw output and outcome as jobEvent calls on its own
// streams, each waiting for this side's acknowledgement.
import { randomUUID } from "node:crypto";
import { parseJobId } from "@fabric/contract";
import type { GuestJob, JobEvent, JobId, JobOutcome, MountGrant, ProcessJob } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { encodePeerJobStart, parsePeerJobReply, peerJobControl, peerJobRecordReader, peerOperation } from "@fabric/contract/peer";
import type { PeerJobRefusal, PeerJobStart } from "@fabric/contract/peer";
import type { LinkInterface } from "@fabric/contract/transports";
import { PeerSessions } from "@fabric/peer";
import type { PeerSession } from "@fabric/peer";

interface ErrorDetails {
  name?: string;
  message?: string;
  code?: unknown;
  [field: string]: unknown;
}

export class WorkspaceClientError extends Error {
  declare code: unknown;
  declare status: number | undefined;

  constructor({ name = "WorkspaceClientError", message, code, ...detail }: ErrorDetails = {}, status?: number) {
    super(message ?? "Execution provider error");
    this.name = name;
    this.code = code;
    this.status = status;
    Object.assign(this, detail);
  }
}

/** How a submission ended on this side. Only `outcome` comes from the provider's run. */
export type PeerJobResult =
  | { readonly refused: PeerJobRefusal }
  | { readonly outcome: JobOutcome }
  | { readonly lost: string; readonly admitted: boolean }
  | { readonly cancelled: true };

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class PeerJobClient {
  readonly sessions: PeerSessions;
  readonly #streams = new WeakMap<PeerSession, Map<number, (body: Buffer) => void>>();

  /** `keepaliveMs` sets how soon a silent provider's session is pinged; three silent intervals close it. */
  constructor({ key, localLinks = [], keepaliveMs }: { key: IdentityKey; localLinks?: readonly LinkInterface[]; keepaliveMs?: number }) {
    this.sessions = new PeerSessions({ key, localLinks, admit: async () => false, ...(keepaliveMs && { keepaliveMs }),
      handle: async (session, frame, body) => {
        if (frame.operation !== peerOperation.jobEvent) throw new Error("Unexpected peer call to a job submitter");
        const deliver = this.#streams.get(session)?.get(frame.handle);
        // The provider stops a job whose submitter no longer has its stream.
        if (!deliver) return { error: 2 };
        deliver(body);
        return {};
      } });
  }

  close() { this.sessions.close(); }

  /**
   * Submit one job and receive its records until the outcome. When `signal` aborts after admission, the provider
   * is told to stop the job; with `settle` this waits for the stopped job's outcome, otherwise it returns at once.
   */
  async submit(target: ProviderAddress, start: PeerJobStart, { signal, onEvent, onAdmitted = () => {}, settle = false }: {
    signal: AbortSignal; onEvent: (event: JobEvent) => void; onAdmitted?: () => void; settle?: boolean }): Promise<PeerJobResult> {
    signal.throwIfAborted();
    let body: Uint8Array;
    try { body = encodePeerJobStart(start); }
    catch (error) {
      // Nothing was sent, so this is a refusal the caller can act on.
      return { refused: { status: 413, name: "TooLarge", message: message(error), host: target.id } };
    }
    let session: PeerSession;
    try { session = await this.sessions.connect(target, signal); }
    catch (error) {
      signal.throwIfAborted();
      return { lost: `Provider ${target.id} is unreachable: ${message(error)}`, admitted: false };
    }
    let streams = this.#streams.get(session);
    if (!streams) this.#streams.set(session, streams = new Map());
    const held = session.frames.retain();
    const stream = session.frames.newStream();
    const finished = Promise.withResolvers<JobOutcome>();
    finished.promise.catch(() => {});
    const read = peerJobRecordReader();
    const deliver = (body: Buffer) => {
      const records = read(body);
      if (!records.ok) {
        finished.reject(new Error(`Invalid job records from the provider: ${records.error.message}`));
        return;
      }
      for (const record of records.value) {
        if (record.kind === "outcome") finished.resolve(record.outcome);
        else if (!signal.aborted || settle) {
          try { onEvent(record.kind === "event" ? record.event : { type: "output", stream: record.stream, data: record.data }); }
          catch { /* Observers do not control the job. */ }
        }
      }
    };
    // Records can be read before the admission reply's continuation runs; they wait for it. A provider sends
    // them only after its reply, so a few at most can arrive first.
    const admission = new AbortController();
    let early: Buffer[] | undefined = [];
    streams.set(stream, body => {
      if (!early) deliver(body);
      else if (early.length === 8) {
        streams.delete(stream);
        admission.abort(new Error("Provider sent job records without admitting the job"));
      } else early.push(body);
    });
    const closed = () => finished.reject(session.frames.signal.reason);
    session.frames.signal.addEventListener("abort", closed, { once: true });
    const stopJob = () => {
      if (session.frames.signal.aborted) return;
      void session.frames.exchange({ operation: peerOperation.job, stream, handle: peerJobControl.cancel }, session.frames.signal, { unref: true })
        .catch(() => {});
    };
    const cancel = () => {
      stopJob();
      if (!settle) finished.reject(signal.reason);
    };
    try {
      let reply: Buffer;
      try {
        reply = await session.frames.exchange({ operation: peerOperation.job, stream, handle: peerJobControl.start, body },
          AbortSignal.any([signal, admission.signal]));
        admission.signal.throwIfAborted();
      } catch (error) {
        // A job admitted after this call was abandoned still belongs to this stream until cancelled.
        stopJob();
        if (signal.aborted) throw signal.reason;
        return { lost: `The submission got no answer: ${message(error)}`, admitted: false };
      }
      const parsed = parsePeerJobReply(reply);
      if (!parsed.ok) {
        stopJob();
        return { lost: `Invalid provider job reply: ${parsed.error.message}`, admitted: false };
      }
      if ("refused" in parsed.value) return { refused: parsed.value.refused };
      onAdmitted();
      // A cancel from an observer of a held record must win over an outcome held behind it.
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      const waiting = early;
      early = undefined;
      for (const body of waiting) deliver(body);
      try { return { outcome: await finished.promise }; }
      catch (error) {
        if (signal.aborted) return { cancelled: true };
        // The result is abandoned, so the provider stops the job rather than run it for nobody.
        stopJob();
        return { lost: message(error), admitted: true };
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      session.frames.signal.removeEventListener("abort", closed);
      streams.delete(stream);
      held();
    }
  }

  /** Run a guest job. A refusal comes back as a refused outcome; a lost submission is never retried. */
  async runGuest(target: ProviderAddress, grant: string, job: GuestJob, signal: AbortSignal, onEvent: (event: JobEvent) => void,
    { id, grants }: { readonly id: JobId; readonly grants: readonly MountGrant[] }): Promise<JobOutcome> {
    const provider = target.id;
    let result: PeerJobResult;
    try { result = await this.submit(target, { kind: "guest", id, grant, job, mountGrants: grants }, { signal, onEvent }); }
    catch (error) {
      return { status: "unknown", provider, reason: message(error) };
    }
    if ("refused" in result) {
      return { status: "refused", reason: { kind: "no-fit", providers: [{ name: result.refused.host, state: "ready", why: result.refused.message }] } };
    }
    if ("cancelled" in result) return { status: "lost", provider, reason: message(signal.reason) };
    if ("lost" in result) return { status: result.admitted ? "lost" : "unknown", provider, reason: result.lost };
    const { outcome } = result;
    if (outcome.status === "lost" && outcome.provider === provider) return outcome;
    if ((outcome.status !== "done" && outcome.status !== "killed") || outcome.receipt.job !== id ||
        outcome.receipt.kind !== "guest" || outcome.receipt.provider.id !== provider ||
        ((job.root || job.backend === "native-vm") && outcome.receipt.backend.kind !== "native-vm") ||
        (job.backend === "wasm" && outcome.receipt.backend.kind !== "wasm") ||
        outcome.receipt.root?.sha256 !== job.root?.sha256) {
      return { status: "lost", provider, reason: "Guest receipt does not match the submission" };
    }
    return outcome;
  }

  /** Run a workspace process. Cancellation waits for the provider to stop the process, then rejects with the reason. */
  async runWorkspace(target: ProviderAddress, grant: string, job: ProcessJob,
    { signal, onEvent = () => {} }: { signal?: AbortSignal; onEvent?: (event: JobEvent) => void } = {}): Promise<JobOutcome> {
    const provider = target.id;
    const parsed = parseJobId(randomUUID());
    if (!parsed.ok) throw new Error(parsed.error.message);
    const id = parsed.value;
    const stop = signal ?? new AbortController().signal;
    const result = await this.submit(target, { kind: "workspace", id, grant, job, mountGrants: [] }, { signal: stop, onEvent, settle: true });
    stop.throwIfAborted();
    if ("refused" in result) {
      const { status, name, message } = result.refused;
      throw new WorkspaceClientError({ name, message }, status);
    }
    if ("cancelled" in result) throw stop.reason;
    if ("lost" in result) {
      return result.admitted
        ? { status: "lost", provider, reason: `The provider disconnected after accepting the job: ${result.lost}` }
        : { status: "unknown", provider, reason: `The provider disconnected before confirming acceptance: ${result.lost}` };
    }
    const { outcome } = result;
    if (outcome.status === "lost" && outcome.provider === provider) return outcome;
    if ((outcome.status !== "done" && outcome.status !== "killed") || outcome.receipt.job !== id ||
        outcome.receipt.provider.id !== provider || outcome.receipt.kind !== "process" || outcome.receipt.cwd !== job.where.cwd) {
      throw new WorkspaceClientError({ name: "ProviderProtocolError", message: "Invalid provider job outcome" });
    }
    return outcome;
  }
}
