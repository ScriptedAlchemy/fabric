import { constants } from "node:os";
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
}

/**
 * One native guest that a provider keeps for many jobs. Each job runs through the launcher, in a cgroup of its own and
 * apart from the others. Resolves once the guest takes jobs.
 */
export async function openStandingGuest(options: StandingGuestOptions) {
  const { provider, agent, root, cpus, memoryMiB, network, workDisk, startupMs, signal, diagnostic } = options;
  const mounts = Array.from({ length: mountCount }, jobFolders);
  let started: StartedGuest | undefined;
  // The hub and agent of a Span run commands beside each other in a guest. A Span of one member sends nothing elsewhere.
  const hub = startSpan({
    providers: [provider], origin: provider.id, agent: () => agent, startupMs, signal,
    diagnostic: (_provider, bytes) => diagnostic?.(bytes),
    async submit(_provider, member): ReturnType<SpanSubmit> {
      try {
        const result = await nativeGuest(["/bin/sh", "-ec", memberBootstrap(true), "fabric-span-bootstrap", String(member.agent.byteLength), provider.name, ""], {
          root, cpus, memoryMiB, signal: member.signal, timeoutMs: longestMs, maxOutputBytes: 0,
          ...(network && { network }), ...(workDisk && { workDisk }),
          exportMounts: mounts.map(({ fs }, index) => ({ fs, guest: mountAt(index) })),
          onEvent: event => { if (event.type === "started") started = event as unknown as StartedGuest; },
          onStdin(writer) {
            // A provider reports the links between members, and one member has none.
            void member.stdout(Buffer.concat(spanFrameParts({ t: "links-ready" })));
            member.onStdin(writer);
          },
          onStdout: member.stdout, onStderr: member.stderr,
        });
        return result.exitCode === 0 ? {} : { error: `The guest's agent ended with ${result.exitCode ?? result.signal}` };
      } catch (error) { return { error: errorMessage(error) }; }
    },
  });
  const opened = await hub.ready();
  if ("error" in opened) {
    await hub.ended();
    throw new Error(`The standing guest did not open. ${opened.error}`);
  }
  const observed = started?.observed;
  let turn = 0;

  return {
    /** What the guest reported of its own size. */
    observed,
    /** Runs one job and waits until everything it started is gone. */
    async run({ id, command, user, memoryMiB, cpus, cwd, folders = [], ...io }: StandingJob): Promise<SpanCommandResult> {
      const index = turn++ % mountCount;
      const mount = mounts[index]!;
      mount.show(id, folders.map(({ fs }) => fs));
      try {
        return await runOnSpan(hub, launcher, ["--memory-mib", String(memoryMiB), "--user", user,
          ...(cpus === undefined ? [] : ["--cpus", String(cpus)]), ...(cwd === undefined ? [] : ["--cwd", cwd]),
          ...folders.flatMap(({ at, readOnly }, folder) => ["--bind", `${mountAt(index)}/${id}/${folder}:${at}${readOnly ? ":ro" : ""}`]),
          "--", ...command], io, true);
      } finally { mount.hide(id); }
    },
    /** Resolves when the guest is gone, for whatever reason. */
    ended: () => hub.ended(),
    /** Lets running jobs finish, then stops the guest. */
    close: () => hub.close(),
  };
}

/** A guest without jobs is stopped after this long. The next job opens another one. */
const idleMs = 600_000;
const openingMs = 120_000;

export interface StandingGuestsOptions extends Pick<StandingGuestOptions, "provider" | "cpus" | "memoryMiB"> {
  agent(): Promise<Uint8Array>;
  /** Holds a root image until the guest that runs on it is gone. */
  root(sha256: Sha256, job: JobId): GuestRootImage | undefined;
  workDisk(signal: AbortSignal): Promise<WorkDisk>;
  /** The backend that a job's receipt names. */
  backend: NativeVmBackend;
  log(message: string): void;
}

type StandingGuest = Awaited<ReturnType<typeof openStandingGuest>>;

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
 * The guests a provider keeps: one for each root image and network. The first job opens one, and so does the first job
 * after a guest was lost. A job that was sent to a guest is never sent to another.
 */
export function standingGuests({ provider, agent, cpus, memoryMiB, root, workDisk, backend, log }: StandingGuestsOptions) {
  interface Entry { opening: Promise<StandingGuest>; jobs: number; idle?: ReturnType<typeof setTimeout> }
  const stop = new AbortController();
  const guests = new Map<string, Entry>();
  const running = new Set<Promise<void>>();

  async function open(sha256: Sha256, network: GuestNetwork, job: JobId) {
    await using held = new AsyncDisposableStack();
    const image = root(sha256, job);
    if (!image) throw new Error("The requested root is no longer prepared on this provider");
    held.use(image);
    const disk = await workDisk(stop.signal);
    held.defer(() => releaseWorkDisk(disk));
    const guest = await openStandingGuest({ provider, agent: await agent(), root: { image: image.image }, cpus, memoryMiB, network, workDisk: disk,
      startupMs: openingMs, signal: stop.signal });
    const lease = held.move();
    const ended = guest.ended().then(() => {
      log(`the standing guest of ${sha256.slice(0, 12)} ended`);
      return lease.disposeAsync();
    }).catch(error => log(`cleaning up a standing guest failed: ${errorMessage(error)}`)).finally(() => running.delete(ended));
    running.add(ended);
    return guest;
  }

  function guestFor(sha256: Sha256, network: GuestNetwork, job: JobId) {
    const key = `${sha256} ${network}`;
    const found = guests.get(key);
    if (found) return found;
    const entry: Entry = { opening: open(sha256, network, job), jobs: 0 };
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

  return {
    async run(job: GuestExecutionJob, { id, signal, onEvent, onStdin }: Pick<GuestExecutionContext, "id" | "signal" | "onEvent" | "onStdin">,
      folders: StandingJob["folders"]) {
      if (!job.root) throw new Error("A standing guest needs a root");
      const network = job.network ?? "isolated";
      const asked = performance.now();
      const entry = guestFor(job.root.sha256, network, id);
      entry.jobs++;
      clearTimeout(entry.idle);
      try {
        const guest = await untilAbort(() => entry.opening, signal);
        const began = performance.now();
        void onEvent({ type: "booted", backend: "native-vm" });
        const captured = captureOutput();
        const take = (stream: "stdout" | "stderr") => (data: Uint8Array) => {
          captured.append(stream, data);
          return onEvent({ type: "output", stream, data });
        };
        const input = onStdin && commandInput();
        if (input) onStdin(input.writer);
        const result = await guest.run({ id, command: [job.command, ...job.args], user: String(job.user ?? 0), memoryMiB: job.memoryMiB, cpus: job.cpus,
          signal, onStdout: take("stdout"), onStderr: take("stderr"), ...(folders && { folders }), ...(job.env && { env: job.env }), ...(job.cwd !== undefined && { cwd: job.cwd }),
          ...(input ? { stdin: input.readable } : job.input !== undefined && {
            stdin: typeof job.input === "object" ? Buffer.from(job.input.base64, "base64") : job.input }),
        }).catch(error => {
          // Everything the job started is gone. The provider reports why it stopped the job, such as its deadline.
          if (signal.aborted) return { exitCode: null, signal: null, error: undefined };
          throw error;
        });
        if (result.error !== undefined) throw new Error(result.error);
        const { stdout, stderr, truncated } = captured.finish();
        return { exitCode: result.exitCode, signal: result.signal === null ? null : signalName(result.signal), stdout, stderr, truncated, backend,
          placement: { mode: "local", ...(guest.observed && { guest: guest.observed }) },
          timing: { bootMs: began - asked, execMs: performance.now() - began, stopMs: 0 } };
      } finally {
        if (!--entry.jobs) {
          entry.idle = setTimeout(() => {
            forget(entry);
            void entry.opening.then(guest => guest.close()).catch(() => {});
          }, idleMs).unref();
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
