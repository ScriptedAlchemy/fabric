// Guest and workspace jobs on pinned peer sessions. The submitter opens a stream with a job call; the provider
// answers admitted or refused, then sends the job's events, raw output and outcome as jobEvent calls on its own
// streams, each waiting for this side's acknowledgement.
import { randomUUID } from "node:crypto";
import { parseJobId, parseMount } from "@fabric/contract";
import type { GuestJob, JobEvent, JobId, JobOutcome, Mount, MountGrant, ParseResult, ProcessJob } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { encodePeerJobInput, encodePeerJobStart, jobInputError, jobInputWriter, parsePeerJobInputReply, parsePeerJobReply,
  peerJobControl, peerJobRecordReader, peerOperation } from "@fabric/contract/peer";
import type { PeerJobRefusal, PeerJobStart, PeerJobWriter } from "@fabric/contract/peer";
import type { LinkInterface } from "@fabric/contract/transports";
import type { SpanJob } from "@fabric/contract/span";
import { PeerSessions } from "@fabric/peer";
import type { PeerSession } from "@fabric/peer";
import { errorMessage } from "@fabric/contract/wire";
import { untilAbort } from "./abort.ts";

export type { PeerJobWriter } from "@fabric/contract/peer";

/** A validated receipt that does not describe the submitted job cannot confirm its outcome. */
export const guestReceiptMismatch = "Guest receipt does not match the submission";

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


type ObserveJob = (event: JobEvent) => unknown;

function jobWriter(session: PeerSession, stream: number, signal: AbortSignal): PeerJobWriter {
  return jobInputWriter(AbortSignal.any([signal, session.frames.signal]), 256 * 1024, 7, async input => {
    const control = encodePeerJobInput(input);
    const reply = await session.frames.exchange({ operation: peerOperation.job, stream, ...control }, signal, { reserveControl: true });
    const parsed = parsePeerJobInputReply(reply);
    if (!parsed.ok) throw jobInputError("InvalidJobInput");
    if (parsed.value) throw jobInputError(parsed.value);
  });
}

function sameMounts(expected: readonly ParseResult<Mount>[], actual: readonly Mount[]) {
  return expected.length === actual.length && expected.every((parsed, index) => {
    if (!parsed.ok) return false;
    const mount = parsed.value;
    const receipt = actual[index]!;
    return receipt.at === mount.at && receipt.export === mount.export && receipt.mode === mount.mode &&
      receipt.snapshot === mount.snapshot && receipt.coherent === mount.coherent;
  });
}

export class PeerJobClient {
  readonly sessions: PeerSessions;
  readonly #streams = new WeakMap<PeerSession, Map<number, (body: Buffer, call: AbortSignal) => Promise<void>>>();

  /** `keepaliveMs` sets how soon a silent provider's session is pinged; three silent intervals close it. */
  constructor({ key, localLinks = [], keepaliveMs }: { key: IdentityKey; localLinks?: readonly LinkInterface[]; keepaliveMs?: number }) {
    this.sessions = new PeerSessions({ key, localLinks, admit: async () => false, ...(keepaliveMs && { keepaliveMs }),
      handle: async (session, frame, body, signal) => {
        // A provider resets a records call whose output it dropped because the job stopped.
        if (frame.operation === peerOperation.reset) return {};
        if (frame.operation !== peerOperation.jobEvent) throw new Error("Unexpected peer call to a job submitter");
        const deliver = this.#streams.get(session)?.get(frame.handle);
        // The provider stops a job whose submitter no longer has its stream.
        if (!deliver) return { error: 2 };
        await deliver(body, signal);
        return {};
      } });
  }

  close() { this.sessions.close(); }

  /**
   * Submit one job and receive its records until the outcome. When `signal` aborts after admission, the provider
   * is told to stop the job; with `settle` this waits for the stopped job's outcome, otherwise it returns at once.
   */
  async submit(target: ProviderAddress, start: PeerJobStart, { signal, onEvent, onAdmitted = () => {}, onStdin, settle = false }: {
    signal: AbortSignal; onEvent: ObserveJob; onAdmitted?: () => void; onStdin?: (writer: PeerJobWriter) => void;
    settle?: boolean }): Promise<PeerJobResult> {
    signal.throwIfAborted();
    let body: Uint8Array;
    try { body = encodePeerJobStart(start); }
    catch (error) {
      // Nothing was sent, so this is a refusal the caller can act on.
      return { refused: { status: 413, name: "TooLarge", message: errorMessage(error), host: target.id } };
    }
    let session: PeerSession;
    try { session = await this.sessions.connect(target, signal); }
    catch (error) {
      signal.throwIfAborted();
      return { lost: `Provider ${target.id} is unreachable: ${errorMessage(error)}`, admitted: false };
    }
    let streams = this.#streams.get(session);
    if (!streams) this.#streams.set(session, streams = new Map());
    const held = session.frames.retain();
    const stream = session.frames.newStream();
    const finished = Promise.withResolvers<JobOutcome>();
    finished.promise.catch(() => {});
    const input = new AbortController();
    const closeInput = () => input.abort(jobInputError("JobStdinClosed"));
    const read = peerJobRecordReader();
    // `call` aborts when the provider drops this call's output, so the records after it are not held behind an observer.
    const deliver = async (body: Buffer, call: AbortSignal) => {
      const records = read(body);
      if (!records.ok) {
        finished.reject(new Error(`Invalid job records from the provider: ${records.error.message}`));
        return;
      }
      for (const record of records.value) {
        if (record.kind === "outcome") {
          closeInput();
          finished.resolve(record.outcome);
        } else if ((!signal.aborted || settle) && !call.aborted) {
          const event = record.kind === "event" ? record.event : { type: "output" as const, stream: record.stream, data: record.data };
          try { await untilAbort(() => onEvent(event), AbortSignal.any([settle ? session.frames.signal : signal, call])); }
          catch { /* Observers do not control the job. */ }
        }
      }
    };
    // Records can be read before the admission reply's continuation runs; they wait for it. A provider sends
    // them only after its reply, so a few at most can arrive first.
    const admission = new AbortController();
    let early: [Buffer, AbortSignal][] | undefined = [];
    let delivering = Promise.resolve();
    const scheduleDelivery = (body: Buffer, call: AbortSignal) => delivering = delivering.then(() => deliver(body, call));
    streams.set(stream, async (body, call) => {
      if (!early) return scheduleDelivery(body, call);
      if (early.length === 8) {
        streams.delete(stream);
        admission.abort(new Error("Provider sent job records without admitting the job"));
      } else early.push([body, call]);
    });
    const closed = () => finished.reject(session.frames.signal.reason);
    session.frames.signal.addEventListener("abort", closed, { once: true });
    const stopJob = () => {
      if (session.frames.signal.aborted) return;
      return session.frames.exchange({ operation: peerOperation.job, stream, handle: peerJobControl.cancel }, session.frames.signal, { unref: !start.span })
        .catch(() => {});
    };
    /** A Span member's stop must reach the provider before the submission settles. */
    const stopBeforeAdmission = async () => {
      const stopped = stopJob();
      if (start.span) await stopped;
    };
    const cancel = () => {
      closeInput();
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
        await stopBeforeAdmission();
        if (signal.aborted) throw signal.reason;
        return { lost: `The submission got no answer: ${errorMessage(error)}`, admitted: false };
      }
      const parsed = parsePeerJobReply(reply);
      if (!parsed.ok) {
        await stopBeforeAdmission();
        return { lost: `Invalid provider job reply: ${parsed.error.message}`, admitted: false };
      }
      if ("refused" in parsed.value) return { refused: parsed.value.refused };
      try {
        onAdmitted();
        // A cancel from an observer of a held record must win over an outcome held behind it.
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        if (start.stdin) onStdin?.(jobWriter(session, stream, input.signal));
      } catch (error) {
        stopJob();
        throw error;
      }
      const waiting = early;
      early = undefined;
      for (const [body, call] of waiting) void scheduleDelivery(body, call);
      try { return { outcome: await finished.promise }; }
      catch (error) {
        if (signal.aborted) return { cancelled: true };
        // The result is abandoned, so the provider stops the job rather than run it for nobody.
        stopJob();
        return { lost: errorMessage(error), admitted: true };
      }
    } finally {
      closeInput();
      signal.removeEventListener("abort", cancel);
      session.frames.signal.removeEventListener("abort", closed);
      streams.delete(stream);
      held();
    }
  }

  /** Run a guest job. A refusal comes back as a refused outcome; a lost submission is never retried. */
  async runGuest(target: ProviderAddress, grant: string, job: GuestJob, signal: AbortSignal, onEvent: ObserveJob,
    { id, grants, onStdin, span, onAdmitted, onRefused }: { readonly id: JobId; readonly grants: readonly MountGrant[]; span?: SpanJob; onAdmitted?: () => void;
      onStdin?: (writer: PeerJobWriter) => void; onRefused?: (refusal: PeerJobRefusal) => void }): Promise<JobOutcome> {
    const provider = target.id;
    const network = job.network ?? "isolated";
    const mounts = (job.mounts ?? []).map(parseMount);
    let phase = "admission unconfirmed";
    const admitted = () => {
      phase = "admitted, guest boot unconfirmed";
      onAdmitted?.();
    };
    const observe = (event: JobEvent) => {
      if (event.type === "booted") phase = "guest booted";
      if (event.type === "output") phase = "guest output received";
      if (event.type === "stopped") phase = "guest stopped";
      return onEvent(event);
    };
    let result: PeerJobResult;
    try { result = await this.submit(target, { kind: "guest", id, grant, job, mountGrants: grants,
      ...(onStdin && { stdin: true }), ...(span && { span }) }, { signal, onAdmitted: admitted, onEvent: observe, ...(onStdin && { onStdin }), settle: !!span }); }
    catch (error) {
      return { status: "unknown", provider, reason: `Submitter (${phase}): ${errorMessage(error)}` };
    }
    if ("refused" in result) {
      onRefused?.(result.refused);
      return { status: "refused", reason: { kind: "no-fit", providers: [{ name: result.refused.host, state: "ready", why: result.refused.message }] } };
    }
    if ("cancelled" in result) return { status: "lost", provider, reason: `Submitter cancelled (${phase}): ${errorMessage(signal.reason)}` };
    if ("lost" in result) return { status: result.admitted ? "lost" : "unknown", provider, reason: `Peer stream (${phase}): ${result.lost}` };
    const { outcome } = result;
    if (outcome.status === "lost" && outcome.provider === provider) return { ...outcome, reason: `Provider reported failure (${phase}): ${outcome.reason}` };
    if ((outcome.status !== "done" && outcome.status !== "killed") || outcome.receipt.job !== id ||
        outcome.receipt.kind !== "guest" || outcome.receipt.provider.id !== provider ||
        ((job.root || job.backend === "native-vm") && outcome.receipt.backend.kind !== "native-vm") ||
        (job.backend === "wasm" && outcome.receipt.backend.kind !== "wasm") ||
        (outcome.receipt.network ?? "isolated") !== network ||
        outcome.receipt.root?.sha256 !== job.root?.sha256 || !sameMounts(mounts, outcome.receipt.mounts ?? [])) {
      return { status: "lost", provider, reason: guestReceiptMismatch };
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
