import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { untilAbort } from "@fabric/client/abort";
import { startSpan } from "@fabric/client/span";
import type { SpanProvider, SpanSubmit } from "@fabric/client/span";
import { runOnSpan } from "@fabric/client/span-run";
import type { SpanCommandResult, SpanRunOptions } from "@fabric/client/span-run";
import { captureOutput } from "@fabric/contract";
import type { GuestNetwork, JobId, NativeVmBackend, Sha256 } from "@fabric/contract";
import type { PeerJobWriter } from "@fabric/contract/peer";
import { spanFrameParts } from "@fabric/contract/span";
import { errorMessage } from "@fabric/contract/wire";
import { releaseWorkDisk } from "@fabric/guest/work-disk";
import type { WorkDisk } from "@fabric/guest/work-disk";
import type { GuestMemory } from "@fabric/guest/native-job";
import type { GuestRootImage } from "@fabric/provider/guest-roots";
import { jobFolders } from "@fabric/provider/job-folders";
import type { GuestExecutionContext, GuestExecutionJob } from "@fabric/provider/job-server";
import { nativeGuest } from "./local.ts";
import { memberBootstrap } from "./span-agent.ts";

const launcher = "/usr/local/bin/fabric-job";
/** Requests to one mount wait for each other, so jobs are spread over a few. */
const mountCount = 4;
const mountAt = (index: number) => `/run/fabric-jobs/${index}`;
/** The longest a timer runs, almost 25 days. The guest is replaced long before. */
const longestMs = 2 ** 31 - 1;

export type JobFolder = Parameters<ReturnType<typeof jobFolders>["show"]>[1][number];

export interface StandingGuestOptions {
  provider: SpanProvider;
  /** The Span agent for this machine's architecture. It starts the jobs and is their launcher. */
  agent: Uint8Array;
  /** The image every job starts from, prepared by prepareRoot. */
  root: { image: string };
  cpus: number;
  memoryMiB: number;
  network?: GuestNetwork;
  workDisk?: WorkDisk;
  startupMs: number;
  /** Ends the guest and every job in it. */
  signal: AbortSignal;
  diagnostic?: (bytes: Buffer) => void;
  /** Called as soon as the guest can take no more jobs, before it is cleaned up. */
  onDown?: () => void;
  /** Called when an open guest gives no sign of life. */
  onSilent?: () => void;
  /** The host paused the guest, or let it run again. Neither the guest nor a job's clock runs meanwhile. */
  onPause?: (paused: boolean) => void;
  onResidentMemory?: (read: () => GuestMemory | undefined) => void;
}

type StartedGuest = { observed: Awaited<ReturnType<typeof nativeGuest>>["observed"] };

export interface StandingJob extends Omit<SpanRunOptions, "cwd"> {
  id: string;
  command: readonly [string, ...string[]];
  user: string;
  memoryMiB: number;
  cpus?: number;
  cwd?: string;
  /** Host folders the job sees. The caller closes them after `run` has settled. */
  folders?: readonly { fs: JobFolder; at: string; readOnly?: boolean }[];
  /** A line the launcher writes to standard error just before the command starts. */
  startedMark?: string;
}

/**
 * One native guest that a provider keeps for many jobs. Each job runs through the launcher, in a cgroup of its own and
 * apart from the others. Resolves once the guest takes jobs.
 */
export async function openStandingGuest(options: StandingGuestOptions) {
  const { provider, agent, root, cpus, memoryMiB, network, workDisk, startupMs, signal, diagnostic, onDown, onResidentMemory,
    onSilent, onPause } = options;
  const mounts = Array.from({ length: mountCount }, jobFolders);
  // One job cannot take the whole disk from the others, and a sixteenth stays for what starts them. A disk its guest
  // formats has no limits.
  const jobDiskMiB = workDisk?.filesystem.madeBy === "host" ? Math.floor(workDisk.bytes * 15 / 32 / 1024 / 1024) : undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let paused = false;
  const listen = () => {
    clearTimeout(silence);
    if (!paused && onSilent) silence = setTimeout(onSilent, silentMs);
  };
  let started: StartedGuest | undefined;
  // The hub and agent of a Span run commands beside each other in a guest. A Span of one member sends nothing elsewhere.
  const hub = startSpan({
    providers: [provider], origin: provider.id, agent: () => agent, startupMs, signal,
    diagnostic: (_provider, bytes) => diagnostic?.(bytes),
    async submit(_provider, member): ReturnType<SpanSubmit> {
      try {
        const result = await nativeGuest(["/bin/sh", "-ec", memberBootstrap(true), "fabric-span-bootstrap", String(member.agent.byteLength), provider.name, ""], {
          root, cpus, memoryMiB, signal: member.signal, timeoutMs: longestMs, maxOutputBytes: 0,
          ...(network && { network }), ...(workDisk && { workDisk }), ...(onResidentMemory && { onResidentMemory }),
          exportMounts: mounts.map(({ fs }, index) => ({ fs, guest: mountAt(index) })),
          onEvent: event => {
            if (event.type === "started") started = event as unknown as StartedGuest;
            if (event.type !== "paused" && event.type !== "resumed") return;
            paused = event.type === "paused";
            if (silence) listen();
            onPause?.(paused);
          },
          onStdin(writer) {
            // A provider reports the links between members, and one member has none.
            void member.stdout(Buffer.concat(spanFrameParts({ t: "links-ready" })));
            member.onStdin({ write: bytes => writer.write(bytes).catch(error => { onDown?.(); throw error; }), end: () => writer.end() });
          },
          onStdout: member.stdout, onStderr: member.stderr,
        });
        return result.exitCode === 0 ? {} : { error: `The guest's agent ended with ${result.exitCode ?? result.signal}` };
      } catch (error) { return { error: errorMessage(error) }; }
      finally { onDown?.(); }
    },
  });
  const opened = await hub.ready();
  if ("error" in opened) {
    await hub.ended();
    throw new Error(`The standing guest did not open. ${opened.error}`);
  }
  const observed = started?.observed;
  let turn = 0;
  // One command prints for as long as the guest lives. A guest that hangs stops printing, with or without jobs. It
  // starts no process, so it goes on in a guest whose jobs have used up all of those, and one that ends is started again.
  const beating = new AbortController();
  void hub.ended().then(() => beating.abort(), () => beating.abort());
  const beat = (async () => {
    while (!beating.signal.aborted) {
      // Nothing is ever written to it, so each read waits out its time.
      await runOnSpan(hub, "/bin/sh", ["-c", `while echo; do read -t ${beatSeconds} _; done`],
        { stdin: new ReadableStream(), onStdout: listen, signal: beating.signal, background: true }).catch(() => {});
      if (!beating.signal.aborted) await sleep(beatSeconds * 1000, undefined, { signal: beating.signal }).catch(() => {});
    }
  })().finally(() => clearTimeout(silence));
  listen();
  const running = new Set<Promise<unknown>>();

  return {
    /** What the guest reported of its own size. */
    observed,
    /** Runs one job and waits until everything it started is gone. */
    async run({ id, command, user, memoryMiB, cpus, cwd, folders = [], startedMark, ...io }: StandingJob): Promise<SpanCommandResult> {
      const index = turn++ % mountCount;
      const mount = mounts[index]!;
      mount.show(id, folders.map(({ fs }) => fs));
      const done = runOnSpan(hub, launcher, ["--memory-mib", String(memoryMiB), "--user", user,
        ...(cpus === undefined ? [] : ["--cpus", String(cpus)]), ...(cwd === undefined ? [] : ["--cwd", cwd]),
        ...(jobDiskMiB === undefined ? [] : ["--disk-mib", String(jobDiskMiB)]),
        ...(startedMark === undefined ? [] : ["--started-mark", startedMark]),
        ...folders.flatMap(({ at, readOnly }, folder) => ["--bind", `${mountAt(index)}/${id}/${folder}:${at}${readOnly ? ":ro" : ""}`]),
        "--", ...command], { ...io, background: true });
      running.add(done);
      try { return await done; }
      finally {
        running.delete(done);
        mount.hide(id);
      }
    },
    /** Resolves when the guest is gone, for whatever reason. */
    ended: () => hub.ended(),
    /** Lets running jobs finish, then stops the guest. */
    async close() {
      await Promise.allSettled(running);
      beating.abort();
      await beat;
      return hub.close();
    },
  };
}

/** A guest without jobs is stopped after this long. The next job opens another one. */
const defaultIdleMs = 600_000;
/** How many guests without jobs are kept, each of which has a disk of its own. */
const maxIdle = 4;
/** A cancelled or late job is confirmed gone by its guest within this long, or the guest is given up. */
const giveUpMs = 10_000;
/** How often a guest shows that it runs, and how long it may stay silent before it is given up. */
const beatSeconds = 2;
const silentMs = 30_000;
/**
 * How long each attempt to open a guest may take. Opening takes under a second, so one that hangs is soon replaced. A
 * loaded host gets the second, longer attempt. No job was sent to a guest that did not open.
 */
const openingMs = [10_000, 60_000];

export interface StandingGuestsOptions extends Pick<StandingGuestOptions, "provider" | "cpus" | "memoryMiB"> {
  agent(): Promise<Uint8Array>;
  /** Holds a root image until the guest that runs on it is gone. */
  root(sha256: Sha256, job: JobId): GuestRootImage | undefined;
  workDisk(signal: AbortSignal): Promise<WorkDisk>;
  /** The backend that a job's receipt names. */
  backend: NativeVmBackend;
  log(message: string): void;
  /** Guests without jobs hold no more of the host's memory than this together. */
  memoryBudgetMiB: number;
  idleMs?: number;
}

type StandingGuest = Awaited<ReturnType<typeof openStandingGuest>>;

/**
 * Takes the launcher's two marks out of a job's standard error. The first says the command started, and until it
 * arrives the command has not run. The second is the last thing the launcher writes, once the exit status is the
 * command's own, so the last bytes of the stream wait until more follow or it ends.
 */
export function startMark(line = `fabric-job: started ${randomUUID()}`) {
  const mark = Buffer.from(`${line}\n`);
  let before: Buffer | undefined = Buffer.alloc(0);
  let held = Buffer.alloc(0);
  /** The end of the stream, for the reason when the launcher fails. */
  let tail = Buffer.alloc(0);
  /** Passes on all but the end of the bytes that could still become the second mark, so output arrives as it comes. */
  const hold = (data: Buffer) => {
    tail = Buffer.concat([tail, data]).subarray(-2000);
    held = Buffer.concat([held, data]);
    let keep = Math.min(held.length, mark.length);
    while (keep > 0 && !held.subarray(held.length - keep).equals(mark.subarray(0, keep))) keep--;
    const out = held.subarray(0, held.length - keep);
    held = held.subarray(held.length - keep);
    return out.length ? out : undefined;
  };
  return {
    line,
    /** What the launcher said, while the command has not started. */
    unstarted: () => before?.toString().slice(-2000).trim(),
    filter(data: Uint8Array): Uint8Array | undefined {
      if (!before) return hold(Buffer.from(data));
      before = Buffer.concat([before, data]);
      const at = before.indexOf(mark);
      if (at < 0) return;
      const rest = Buffer.concat([before.subarray(0, at), before.subarray(at + mark.length)]);
      before = undefined;
      return hold(rest);
    },
    /** Once the stream has ended: whether its status is the command's own, and the bytes still held. */
    finish() {
      const ended = !before && held.equals(mark);
      const rest = ended ? Buffer.alloc(0) : held;
      held = Buffer.alloc(0);
      return { ended, rest: rest.length ? rest : undefined, said: tail.toString().trim() };
    },
  };
}

/**
 * Why a job that was not cancelled has no outcome of its own, or nothing when it has one. A status, or a signal, is the
 * command's only when the launcher's second mark ends standard error. The launcher outlives a job the kernel ends for
 * want of memory: past the job's own limit it gives the mark and ends itself as the job ended, and when the guest as a
 * whole ran out it gives no mark and says so.
 */
export function launcherVerdict(said: { unstarted: string | undefined; ended: boolean; tail: string }, ended: { signal: number | null }, memoryMiB: number) {
  if (said.unstarted !== undefined) {
    // The launcher runs within the job's memory limit, and the kernel ends it there without a word.
    const killed = ended.signal === null ? "" : ` The launcher was ended by ${signalName(ended.signal)}${
      ended.signal === constants.signals.SIGKILL ? `, most likely past the job's ${memoryMiB} MiB of memory` : ""}.`;
    return `The job's command did not run.${killed} ${said.unstarted}`.trim();
  }
  if (!said.ended) {
    const killed = ended.signal === null ? "" : ` It was ended by ${signalName(ended.signal)}.`;
    return `The job's launcher ended before it could say how the command ended.${killed} ${said.tail}`.trim();
  }
}

/**
 * A guest's memory for jobs whose limits fill the budget. Its kernel and agent need some of their own, and without it the
 * guest as a whole runs out while each job is within its limit.
 */
export const guestMemoryMiB = (budgetMiB: number) => budgetMiB + 256 + Math.ceil(budgetMiB / 32);

/** Passes a job's input on as the chunks a command reads. A write settles once the command takes it. */
function commandInput() {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const input = writable.getWriter();
  // The caller may reuse its bytes once the write settles.
  const writer: PeerJobWriter = { write: bytes => input.write(bytes.slice()), end: () => input.close() };
  return { readable, writer };
}

const signalName = (number: number) => Object.entries(constants.signals).find(([, value]) => value === number)?.[0] ?? String(number);

/**
 * The guests a provider keeps: one for each submitter, project, root image and network. The first job opens one, and so
 * does the first job after a guest was lost. A job that was sent to a guest is never sent to another.
 */
export function standingGuests({ provider, agent, cpus, memoryMiB, root, workDisk, backend, log, memoryBudgetMiB, idleMs = defaultIdleMs }: StandingGuestsOptions) {
  interface Entry {
    opening: Promise<StandingGuest>;
    jobs: number;
    ready?: true;
    paused?: boolean;
    /** Hear of the host pausing this guest, one for each running job. */
    pauses: Set<(paused: boolean) => void>;
    /** Ends this guest and every job in it. */
    kill: AbortController;
    /** Reads what the guest holds of the host's memory, and nothing once its VM is gone. */
    memory?: () => GuestMemory | undefined;
    idle?: ReturnType<typeof setTimeout>;
    idleSince?: number;
  }
  const stop = new AbortController();
  const guests = new Map<string, Entry>();
  const running = new Set<Promise<void>>();

  async function open(entry: Omit<Entry, "opening">, sha256: Sha256, network: GuestNetwork, job: JobId, down: () => void) {
    await using held = new AsyncDisposableStack();
    const image = root(sha256, job);
    if (!image) throw new Error("The requested root is no longer prepared on this provider");
    held.use(image);
    const binary = await agent();
    let guest: StandingGuest | undefined;
    for (const [attempt, startupMs] of openingMs.entries()) {
      // A VM takes its disk with it, so each attempt has its own.
      const disk = await workDisk(stop.signal);
      try {
        guest = await openStandingGuest({ provider, agent: binary, root: { image: image.image }, cpus, memoryMiB: guestMemoryMiB(memoryMiB), network, workDisk: disk,
          startupMs, signal: AbortSignal.any([stop.signal, entry.kill.signal]),
          onDown: () => { if (entry.ready) down(); },
          onSilent: () => {
            log(`the standing guest of ${sha256.slice(0, 12)} gave no sign of life for ${silentMs / 1000} s and is given up`);
            down();
            entry.kill.abort(new Error("The guest stopped answering"));
          },
          onPause: paused => {
            entry.paused = paused;
            for (const hear of entry.pauses) hear(paused);
          },
          onResidentMemory: read => { entry.memory = read; } });
        held.defer(() => releaseWorkDisk(disk));
        break;
      } catch (error) {
        await releaseWorkDisk(disk);
        if (attempt === openingMs.length - 1 || stop.signal.aborted || entry.kill.signal.aborted) throw error;
        log(`opening a standing guest failed, so another is tried: ${errorMessage(error)}`);
      }
    }
    if (!guest) throw new Error("No standing guest opened");
    entry.ready = true;
    const lease = held.move();
    const ended = guest.ended().then(() => {
      log(`the standing guest of ${sha256.slice(0, 12)} ended`);
      return lease.disposeAsync();
    }).catch(error => log(`cleaning up a standing guest failed: ${errorMessage(error)}`)).finally(() => running.delete(ended));
    running.add(ended);
    return guest;
  }

  function guestFor(owner: string, sha256: Sha256, network: GuestNetwork, job: JobId) {
    const key = JSON.stringify([owner, sha256, network]);
    const found = guests.get(key);
    if (found) {
      // A VM that died a moment ago may not have been noticed yet, and a job sent to it would be lost unstarted.
      if (!found.ready || !found.memory || found.memory()) return found;
      forget(found);
    }
    const state = { jobs: 0, pauses: new Set<(paused: boolean) => void>(), kill: new AbortController() };
    const entry: Entry = Object.assign(state, { opening: open(state, sha256, network, job, () => forget(entry)) });
    guests.set(key, entry);
    const gone = () => forget(entry);
    entry.opening.then(guest => guest.ended()).then(gone, gone);
    return entry;
  }

  /** From here the next job opens another guest. */
  function forget(entry: Entry) {
    for (const [key, kept] of guests) if (kept === entry) guests.delete(key);
    clearTimeout(entry.idle);
  }

  function retire(entry: Entry) {
    forget(entry);
    void entry.opening.then(guest => guest.close()).catch(() => {});
  }

  /** Closes the guests idle the longest until those left are few enough and fit in the provider's memory budget. */
  function trimIdle() {
    const idle = [...guests.values()].filter(entry => !entry.jobs).sort((a, b) => a.idleSince! - b.idleSince!);
    const resident = (entry: Entry) => entry.memory?.()?.residentMiB ?? 0;
    let held = idle.reduce((sum, entry) => sum + resident(entry), 0);
    while (idle.length > maxIdle || idle.length && held > memoryBudgetMiB) {
      const oldest = idle.shift()!;
      held -= resident(oldest);
      retire(oldest);
    }
  }

  return {
    async run(job: GuestExecutionJob, { id, signal, onEvent, onStdin }: Pick<GuestExecutionContext, "id" | "signal" | "onEvent" | "onStdin">,
      folders: StandingJob["folders"]) {
      if (!job.root || !job.standing) throw new Error("A standing guest needs a root and a project");
      const network = job.network ?? "isolated";
      const asked = performance.now();
      const { submitter, project } = job.standing;
      const entry = guestFor(JSON.stringify([submitter, project]), job.root.sha256, network, id);
      entry.jobs++;
      clearTimeout(entry.idle);
      // The job's clock is the provider's. It hears of a paused guest as it does for a job with a VM of its own.
      const hear = (paused: boolean) => void onEvent({ type: paused ? "paused" : "resumed" });
      entry.pauses.add(hear);
      if (entry.paused) hear(true);
      let overdue: ReturnType<typeof setTimeout> | undefined;
      // Also for a job that stops while its guest is still opening: a guest that is not open by then is given up.
      const stopping = () => {
        overdue = setTimeout(() => {
          if (entry.paused) return stopping();
          log(`job ${id}: its guest did not confirm the job's end within ${giveUpMs / 1000} s, so the guest is given up`);
          forget(entry);
          entry.kill.abort(new Error("The guest stopped answering"));
        }, giveUpMs);
        // An open guest has no more to confirm for a job it never got.
        void entry.opening.then(() => { if (!sent) clearTimeout(overdue); }, () => clearTimeout(overdue));
      };
      let sent = false;
      signal.addEventListener("abort", stopping, { once: true });
      try {
        const guest = await untilAbort(() => entry.opening, signal);
        sent = true;
        const began = performance.now();
        void onEvent({ type: "booted", backend: "native-vm" });
        const captured = captureOutput();
        const take = (stream: "stdout" | "stderr") => (data: Uint8Array) => {
          captured.append(stream, data);
          return onEvent({ type: "output", stream, data });
        };
        const mark = startMark();
        const keep = take("stderr");
        const input = onStdin && commandInput();
        if (input) onStdin(input.writer);
        const result = await guest.run({ id, command: [job.command, ...job.args], user: String(job.user ?? 0), memoryMiB: job.memoryMiB, cpus: job.cpus,
          signal, startedMark: mark.line, onStdout: take("stdout"), ...(folders && { folders }), ...(job.env && { env: job.env }), ...(job.cwd !== undefined && { cwd: job.cwd }),
          onStderr: data => {
            const own = mark.filter(data);
            return own && keep(own);
          },
          ...(input ? { stdin: input.readable } : job.input !== undefined && {
            stdin: typeof job.input === "object" ? Buffer.from(job.input.base64, "base64") : job.input }),
        }).catch(error => {
          // Everything the job started is gone. The provider reports why it stopped the job, such as its deadline.
          if (signal.aborted) return { exitCode: null, signal: null, error: undefined };
          throw error;
        });
        if (result.error !== undefined && !signal.aborted) throw new Error(result.error);
        // The launcher's own exit status is not the job's.
        const unstarted = mark.unstarted();
        const { ended, rest, said } = mark.finish();
        if (rest) await keep(rest);
        const lost = signal.aborted ? undefined : launcherVerdict({ unstarted, ended, tail: said }, result, job.memoryMiB);
        if (lost !== undefined) throw new Error(lost);
        const { stdout, stderr, truncated } = captured.finish();
        return { exitCode: result.exitCode, signal: result.signal === null ? null : signalName(result.signal), stdout, stderr, truncated, backend,
          placement: { mode: "local", ...(guest.observed && { guest: guest.observed }) },
          timing: { bootMs: began - asked, execMs: performance.now() - began, stopMs: 0 } };
      } finally {
        signal.removeEventListener("abort", stopping);
        entry.pauses.delete(hear);
        if (sent) clearTimeout(overdue);
        if (!--entry.jobs) {
          entry.idleSince = performance.now();
          entry.idle = setTimeout(() => retire(entry), idleMs).unref();
          trimIdle();
        }
      }
    },
    /** Stops every guest and waits until each is gone. */
    async close() {
      stop.abort(new Error("The provider is shutting down"));
      await Promise.allSettled([...guests.values()].map(({ opening }) => opening));
      await Promise.all(running);
    },
  };
}
