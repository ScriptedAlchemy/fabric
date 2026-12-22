import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { writeOutput } from "./output.ts";
import { parseArgs } from "node:util";
import { decodeJsonText, jobInputPath, parseReceipt, type ProviderId } from "@fabric/contract";
import { fabricHome, privateDirectory } from "@fabric/provider/provider-identity";
import { errorMessage } from "@fabric/contract/wire";
import { encodeJobRecord } from "./job-record.ts";
import type { JobRecord, SettledRecord } from "./job-record.ts";
import { isolatedNetworkFailure, jobHighlights, localBaseline } from "./job-summary.ts";
import type { Distribution } from "./job-summary.ts";
import type { CheckVerification } from "./check-inputs.ts";
import type { verifyVitest } from "./vitest-report.ts";
import { UsageError } from "./usage.ts";

const logLimit = 1024 * 1024;
const historyTimeoutMs = 5000;
const sqliteBusy = 5;
const settleRetryMs = 50;
const week = 7 * 86400_000;

/** fabric submit sets this in the child it forks. The child reports its first tracked job over IPC. */
export const submitTokenVariable = "FABRIC_SUBMIT_TOKEN";
export type SubmitReport = { id: string } & (
  | { type: "fabric-submit-registered" }
  /** The job starts while the history is busy. Another report follows. */
  | { type: "fabric-submit-delayed" }
  | { type: "fabric-submit-unrecorded"; outcome: string });

function reportSubmission(report: SubmitReport) {
  const token = process.env[submitTokenVariable];
  if (token === undefined) return;
  if (report.type !== "fabric-submit-delayed") delete process.env[submitTokenVariable];
  if (process.send && process.connected) process.send({ ...report, token }, () => {});
}

export interface JobSpec {
  terminal?: string;
  program: string;
  placement: string;
  reason: string;
  workload: string;
  mode?: "span" | "local" | "portable" | "fleet" | "workspace" | "environment";
  network?: "isolated" | "direct";
  requested?: { cpus?: number; memoryMiB?: number };
}

export interface Job extends JobSpec {
  id: string;
  state: string;
  started: number;
  finished?: number;
  exitCode?: number;
  problem?: string;
  receipt?: unknown;
  verification?: CheckVerification;
  vitest?: ReturnType<typeof verifyVitest>;
  /** History retained only the first 1 MiB of output. */
  clipped?: boolean;
  /** The provider's captured copy was cut and no output events carried the rest. */
  truncated?: { stdout: boolean; stderr: boolean };
  distribution?: Distribution;
  refusals?: string[];
  /** The providers running the job, once they have admitted it. */
  providers?: ProviderId[];
  /** Local streams whose reader exited while the job ran. The job kept running and its log kept filling. */
  readerClosed?: ("stdout" | "stderr")[];
  resources?: { provider: string; backend?: string; cpus?: number; memoryMiB?: number; cpuMs?: number; maxRssKiB?: number; execMs?: number; processes?: number; successfulProcesses?: number }[];
}

// A PID can be reused after a crash. Keep the start identity private to live history rows.
let ownStart: string | undefined;
export function processStart(pid: number) {
  if (pid === process.pid && ownStart) return ownStart;
  try {
    let start;
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22 is in ticks since boot. The parenthesized process name can contain spaces and ')'.
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      if (ticks) start = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() + ":" + ticks;
    } else if (process.platform === "darwin") {
      start = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="],
        { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
    }
    if (pid === process.pid) ownStart = start;
    return start;
  } catch { return undefined; }
}

export function ownerGone(pid: number, expected?: string) {
  try { process.kill(pid, 0); }
  catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH"; }
  const current = expected && processStart(pid);
  return !!current && current !== expected;
}

function settlement(job: Job): SettledRecord {
  const parsed = job.receipt === undefined ? undefined : parseReceipt(job.receipt);
  const receipt = parsed?.ok ? parsed.value : undefined;
  const lost = (stream: "stdout" | "stderr") => !!job.truncated?.[stream] || !!receipt?.undelivered?.[stream] || !!job.readerClosed?.includes(stream);
  return {
    type: "settled", id: job.id, state: job.state as SettledRecord["state"],
    ...(receipt && { provider: receipt.provider.name, backend: receipt.backend.kind }),
    clipped: { stdout: lost("stdout"), stderr: lost("stderr") },
    ...(job.exitCode !== undefined && { exitCode: job.exitCode }),
  };
}

function storedJob(value: unknown): value is Job & { ownerStart?: string } {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string" &&
    "started" in value && Number.isSafeInteger(value.started) && "state" in value && typeof value.state === "string" &&
    (!("ownerStart" in value) || typeof value.ownerStart === "string");
}

function lazy<T>(create: () => T) {
  let value: T | undefined;
  return () => value ??= create();
}

function jobReader(db: DatabaseSync, persist?: (job: Job) => void, open = () => db) {
  // Preparing reads the schema, which another process can hold, so each statement waits for its first use.
  const all = lazy(() => open().prepare("SELECT details,owner,cancelled FROM jobs ORDER BY started DESC,rowid DESC"));
  const latest = lazy(() => open().prepare("SELECT details,owner,cancelled FROM jobs ORDER BY started DESC,rowid DESC LIMIT 1"));
  const lookup = lazy(() => open().prepare("SELECT details,owner,cancelled FROM jobs WHERE substr(id,1,length(?))=? LIMIT 2"));
  const output = lazy(() => open().prepare("SELECT coalesce(substr(output,?),x'') AS bytes FROM jobs WHERE id=?"));
  function readRow(row: Record<string, unknown>) {
    const details = String(row.details);
    const decoded = decodeJsonText(details, { maxNodes: details.length });
    const value: unknown = decoded.ok && decoded.value;
    if (!storedJob(value)) throw new Error("Invalid job history entry.");
    const { ownerStart, ...job } = value;
    if (job.finished === undefined) {
      if (row.cancelled) job.state = "cancelling";
      if (ownerGone(Number(row.owner), ownerStart)) {
        job.state = "unknown";
        delete job.exitCode;
        job.problem = "The submitting process disappeared. Check for side effects before retrying.";
        job.finished = Date.now();
        persist?.(job);
      }
    }
    return job;
  }
  function list() { return all().all().map(readRow); }
  function find(prefix: string) {
    const matches = lookup().all(prefix, prefix);
    if (matches.length !== 1 || !prefix) throw new UsageError(matches.length ? "Ambiguous job ID." : "No matching job.");
    return readRow(matches[0]!);
  }
  function newest() {
    const row = latest().get();
    return row ? readRow(row) : undefined;
  }
  return {
    [Symbol.dispose]() { db.close(); },
    list, find, newest,
    /** Earlier jobs, for a choice that can do without them. Undefined when other processes keep the history busy. */
    earlier() {
      try { return list(); }
      catch (error) { if (!isSqliteBusy(error)) throw error; }
    },
    logs(prefix: string, offset = 0) {
      const row = output().get(offset + 1, find(prefix).id);
      if (!(row?.bytes instanceof Uint8Array)) throw new Error("Job logs expired.");
      return Buffer.from(row.bytes);
    },
  };
}

export async function readHistory(home: string) {
  let file;
  try {
    const path = await realpath(home);
    const directory = await lstat(path);
    if (!directory.isDirectory() || directory.mode & 0o077 || process.getuid && directory.uid !== process.getuid()) throw new Error("Fabric state must be a private directory.");
    file = join(path, "jobs.sqlite");
    const info = await lstat(file);
    if (!info.isFile()) throw new Error("Expected a job database.");
    // Another process has opened its first history and not yet created the table.
    if (!info.size) return undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  return jobReader(new DatabaseSync(file, { timeout: historyTimeoutMs, readOnly: true }));
}

export function isSqliteBusy(error: unknown) {
  return error instanceof Error && "errcode" in error && (Number(error.errcode) & 0xff) === sqliteBusy;
}

export async function history(home = fabricHome()) {
  await privateDirectory(home);
  const db = new DatabaseSync(join(home, "jobs.sqlite"), { timeout: historyTimeoutMs });
  /**
   * Use the history only if no other process holds it. A job must neither fail nor stall because the file is
   * busy, so what could not be written waits for the timer. Returns whether the history was free.
   */
  function unlessBusy(use: () => void) {
    db.exec("PRAGMA busy_timeout = 0");
    try {
      use();
      return true;
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      return false;
    } finally {
      db.exec(`PRAGMA busy_timeout = ${historyTimeoutMs}`);
    }
  }
  const table = lazy(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, owner INTEGER NOT NULL, started INTEGER NOT NULL, finished INTEGER,
      cancelled INTEGER DEFAULT 0, details TEXT NOT NULL, output BLOB DEFAULT x''
    ) STRICT`);
    return db;
  });
  try {
    db.exec("PRAGMA secure_delete = ON");
    unlessBusy(table);
  } catch (error) {
    db.close();
    throw error;
  }
  const store = lazy(() => table().prepare("UPDATE jobs SET details=?, finished=? WHERE id=? AND finished IS NULL"));
  const reader = jobReader(db, job => store().run(JSON.stringify(job), job.finished ?? null, job.id), table);
  const { list, find } = reader;
  function compact() {
    // Keep small gaps for new logs. Repack an idle history after a large expiry, including older free pages.
    const idle = db.prepare(`SELECT 1 FROM pragma_freelist_count, pragma_page_size, pragma_page_count
      WHERE freelist_count * page_size >= 4194304 AND freelist_count * 4 >= page_count
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE finished IS NULL)`).get();
    if (!idle) return;
    try { db.exec("VACUUM"); }
    catch (error) {
      // Compaction needs free space and an exclusive lock. An upcoming job can reuse the pages in place.
      if (!(error instanceof Error && "errcode" in error && [5, 6, 13].includes(Number(error.errcode) & 255))) throw error;
    }
  }
  function prune(olderThan: number, keep: number, dry = false) {
    const expired = list().filter(job => job.finished !== undefined)
      .filter((job, i) => job.finished! <= olderThan || i >= keep);
    if (!dry) {
      const remove = db.prepare("DELETE FROM jobs WHERE id=? AND finished IS NOT NULL");
      for (const job of expired) remove.run(job.id);
      compact();
    }
    return expired.map(job => job.id);
  }
  return {
    ...reader, prune,
    cancel(prefix: string) {
      const job = find(prefix);
      if (job.terminal && job.finished === undefined) throw new UsageError(`This job attaches to a persistent shell. Use Ctrl-] to detach or fabric env stop ${job.terminal} to stop the guest.`);
      if (!db.prepare("UPDATE jobs SET cancelled=1 WHERE id=? AND finished IS NULL").run(job.id).changes) {
        throw new UsageError("That job has already ended.");
      }
      return job.id;
    },
    async track(spec: JobSpec, parent: AbortSignal, execute: (context: JobContext) => Promise<number>, recordFd?: number) {
      const job: Job = { ...spec, id: randomUUID(), started: Date.now(), state: "starting" };
      const ownerStart = processStart(process.pid);
      const details = () => JSON.stringify(job.finished === undefined ? { ...job, ownerStart } : job);
      const update = () => store().run(details(), job.finished ?? null, job.id);
      const stop = new AbortController();
      const signal = AbortSignal.any([parent, stop.signal]);
      const cancellation = lazy(() => db.prepare("SELECT cancelled FROM jobs WHERE id=?"));
      const append = lazy(() => db.prepare("UPDATE jobs SET output=CAST(output || ? AS BLOB) WHERE id=?"));
      const record = (value: JobRecord) => { if (recordFd !== undefined) writeSync(recordFd, encodeJobRecord(value)); };
      let remaining = logLimit;
      let pending = 0;
      let exitCode: number | undefined;
      let executionFailed = false;
      let historyFailure: Error | undefined;
      const published = () => job.verification?.status === "verified" && job.verification.artifacts;
      let buffer = Buffer.allocUnsafe(64 * 1024);
      let unsaved = false;
      let localMedianMs: number | undefined;
      let recorded = false;
      let announced = false;
      /** Callers look a job up by the ID they receive, so they get it once the history holds the job. */
      function announce() {
        if (!recorded || announced) return;
        announced = true;
        reportSubmission({ type: "fabric-submit-registered", id: job.id });
        record({ type: "registered", id: job.id });
      }
      /** The job runs without this record until the history is free, so every save tries it first. */
      function register() {
        if (recorded) return;
        prepare();
        insert();
      }
      function prepare() {
        table();
        prune(Date.now() - week, 99);
        if (spec.mode === "span") localMedianMs = localBaseline(list(), spec.workload);
      }
      function insert() {
        db.prepare("INSERT INTO jobs(id,owner,started,details) VALUES (?,?,?,?)")
          .run(job.id, process.pid, job.started, details());
        recorded = true;
      }
      function flush() {
        if (pending) append().run(buffer.subarray(0, pending), job.id);
        pending = 0;
      }
      /** Followers stop at the clipped flag, so the output goes first. */
      function save() {
        unlessBusy(() => {
          register();
          flush();
          if (unsaved) update();
          unsaved = false;
        });
        announce();
      }
      /** Store the ended job whole or not at all, so that no finished job is left looking active. */
      function finish() {
        if (!recorded) prepare();
        if (job.distribution && localMedianMs !== undefined) job.distribution.localMedianMs = localMedianMs;
        const before = { recorded, pending };
        try {
          db.exec("BEGIN IMMEDIATE");
          if (!recorded) insert();
          flush();
          update();
          db.exec("COMMIT");
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          ({ recorded, pending } = before);
          throw error;
        }
      }
      /** Wait up to a minute for a busy history, or five seconds after a cancellation. A signal ends the wait. */
      async function settle() {
        const cancelled = parent.aborted;
        for (let left = (cancelled ? historyTimeoutMs : 60_000) / settleRetryMs; !unlessBusy(finish); left--) {
          if (left <= 0 || parent.aborted !== cancelled) throw new Error("Other processes kept the job history busy.");
          await delay(settleRetryMs);
        }
      }
      unlessBusy(register);
      const timer = setInterval(() => {
        try {
          save();
          if (recorded) unlessBusy(() => {
            if (cancellation().get(job.id)?.cancelled) stop.abort(new Error("Cancelled by fabric cancel."));
          });
        } catch (error) {
          if (!signal.aborted) {
            historyFailure = error instanceof Error ? error : new Error(String(error));
            stop.abort(historyFailure);
          }
        }
      }, 200);
      timer.unref();
      try {
        announce();
        if (!recorded) reportSubmission({ type: "fabric-submit-delayed", id: job.id });
        signal.throwIfAborted();
        const status = await execute({
          id: job.id, signal, job,
          exited(code) { exitCode = code; },
          output(bytes) {
            const take = Math.min(remaining, bytes.length);
            const first = remaining === logLimit;
            if (pending + take > buffer.length) save();
            if (pending + take > buffer.length) {
              const larger = Buffer.allocUnsafe(logLimit);
              buffer.copy(larger, 0, 0, pending);
              buffer = larger;
            }
            buffer.set(bytes.subarray(0, take), pending);
            pending += take;
            remaining -= take;
            if (take < bytes.length && !job.clipped) job.clipped = unsaved = true;
            if (first || unsaved) save();
          },
          update(fields) {
            Object.assign(job, fields);
            unsaved = true;
            save();
          },
        });
        if (historyFailure && !published()) throw historyFailure;
        return status;
      } catch (error) {
        executionFailed = true;
        job.problem = errorMessage(error);
        if (historyFailure && !published() && job.problem !== historyFailure.message) {
          job.problem = `${historyFailure.message} ${job.problem}`;
        }
        throw error;
      } finally {
        clearInterval(timer);
        if (signal.aborted && !historyFailure && !published()) {
          job.state = "cancelled";
          if (signal.reason === 130 || signal.reason === 143) job.problem = `Cancelled by ${signal.reason === 130 ? "SIGINT" : "SIGTERM"}.`;
        } else if (exitCode !== undefined) {
          job.exitCode = exitCode;
          // A command that exited 0 still fails when its declared outputs could not be verified.
          job.state = exitCode || executionFailed || job.verification?.status === "incomplete" ? "failed" : "succeeded";
        } else if (job.state === "starting") {
          job.state = "refused";
        } else if (job.state === "admitted" || job.state === "running") {
          job.state = "unknown";
        }
        if ((job.state === "unknown" || job.state === "lost") && !job.problem?.includes("before retrying")) {
          job.problem = [job.problem, "Check for side effects before retrying."].filter(Boolean).join(" ");
        }
        job.finished = Date.now();
        try { await settle(); }
        catch (error) {
          process.stderr.write(`fabric: job ${job.id} ended, but its history record is incomplete or missing. ${errorMessage(error)}\n`);
        }
        announce();
        if (!recorded) {
          // Without the ID, the caller could take this job for one that never started and run it again.
          const outcome = [job.exitCode === undefined ? `ended ${job.state}` : `ran and exited ${job.exitCode}`, job.problem].filter(Boolean).join(". ");
          reportSubmission({ type: "fabric-submit-unrecorded", id: job.id, outcome });
          record({ type: "registered", id: job.id });
        }
        if (recordFd !== undefined) record(settlement(job));
      }
    },
  };
}

export interface JobContext {
  id: string;
  signal: AbortSignal;
  /** The job as it stands, whether or not the history has it yet. */
  job: Readonly<Job>;
  /** Only the guest backend can confirm an exit. The CLI's return value is independent. */
  exited(code: number): void;
  output(bytes: Uint8Array): void;
  update(fields: Partial<Pick<Job, "placement" | "providers" | "reason" | "state" | "problem" | "receipt" | "truncated" | "resources" | "distribution" | "refusals" | "verification" | "vitest" | "readerClosed">>): void;
}

function processSummary(host: NonNullable<Job["resources"]>[number]) {
  if (host.successfulProcesses !== undefined) {
    return host.processes !== undefined
      ? `${host.successfulProcesses} of ${host.processes} ${host.processes === 1 ? "process" : "processes"} succeeded`
      : `${host.successfulProcesses} successful ${host.successfulProcesses === 1 ? "process" : "processes"}`;
  }
  return host.processes !== undefined && `${host.processes} ${host.processes === 1 ? "process" : "processes"}`;
}

export async function jobCommand(command: string, args: string[], signal: AbortSignal) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    json: { type: "boolean" }, follow: { type: "boolean", short: "f" }, watch: { type: "boolean" },
  } });
  if (values.follow && (command !== "logs" || values.json)) throw new UsageError("Use fabric logs JOB --follow without --json.");
  if (values.watch && (command !== "top" || values.json)) throw new UsageError("Use fabric top --watch without --json.");
  if (command === "wait") return waitForJob(positionals, !!values.json, signal);
  const listing = command === "ps" || command === "top";
  if (positionals.length !== (listing ? 0 : 1)) throw new UsageError(`Use fabric ${command}${listing ? "" : " JOB"} [--json].`);
  const requestedId = positionals[0]!;
  if (command === "cancel") {
    using store = await history();
    const cancelled = store.cancel(requestedId);
    console.log(values.json ? JSON.stringify({ cancelled }) : `Cancellation requested for ${cancelled}`);
    return 0;
  }
  if (listing) {
    do {
      using store = await readHistory(fabricHome());
      const jobs = (store?.list() ?? []).filter(job => command === "ps" || job.finished === undefined);
      if (values.json) console.log(JSON.stringify(jobs));
      else {
        if (values.watch && process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
        if (command === "top") await (await import("./status.ts")).statusCommand([], jobs.length > 0);
        if (!jobs.length) console.log(command === "ps" ? "No jobs yet. Try fabric run --no-project uname -sm." : "No active jobs.");
        else console.log("JOB          STATE        ELAPSED    PLACEMENT     PROGRAM");
        for (const job of jobs) console.log(job.id.slice(0, 12), job.state.padEnd(12),
          ((((job.finished ?? Date.now()) - job.started) / 1000).toFixed(1) + "s").padEnd(10), job.placement.padEnd(13), job.program);
      }
      if (values.watch) await delay(2000, undefined, { signal });
    } while (values.watch);
    return 0;
  }
  using store = await readHistory(fabricHome());
  if (!store) throw new UsageError("No matching job.");
  const id = requestedId === "last" && (command === "logs" || command === "explain")
    ? store.newest()?.id ?? requestedId
    : requestedId;
  if (command === "logs") {
    let job = store.find(id);
    let offset = 0;
    for (;;) {
      const bytes = store.logs(job.id, offset);
      if (values.json) {
        const encoding = isUtf8(bytes) ? "utf8" : "base64";
        console.log(JSON.stringify({ output: bytes.toString(encoding), encoding, clipped: !!job.clipped }));
      }
      else if (bytes.length) await writeOutput(process.stdout, bytes, signal);
      offset += bytes.length;
      if (!values.follow || job.finished !== undefined || job.clipped || offset >= logLimit) break;
      await delay(200, undefined, { signal });
      job = store.find(job.id);
    }
    if (job.clipped && !values.json) console.error("fabric: log clipped at 1 MiB.");
  } else {
    const job = store.find(id);
    if (values.json || command === "inspect") console.log(JSON.stringify(job, null, values.json ? 0 : 2));
    else {
      const elapsed = (job.finished ?? Date.now()) - job.started;
      console.log(`${job.program} on ${job.placement} · ${job.state} · ${elapsed} ms`);
      console.log(job.reason);
      if (job.network) console.log(job.network === "isolated" ? "Network: isolated (no outbound connections)" : "Network: direct");
      if (job.verification) {
        const check = job.verification;
        console.log(`Check inputs: ${check.status}`);
        if (check.frozen) console.log(`Frozen input SHA-256: ${check.frozen.digest}`);
        if (check.status === "verified" && check.artifacts) console.log(`Artifacts: ${check.artifacts.directory}`);
        for (const problem of check.problems) console.log(problem);
      }
      const receipt = job.receipt === undefined ? undefined : parseReceipt(job.receipt);
      if (receipt?.ok && receipt.value.kind === "guest") {
        for (const { name, bytes, sha256 } of receipt.value.inputs ?? []) console.log(`Input ${jobInputPath(name)} · ${bytes} bytes · SHA-256 ${sha256}`);
      }
      for (const line of jobHighlights(job)) console.log(line);
      for (const host of job.resources ?? []) {
        const parts = [host.provider, host.backend, host.cpus && `${host.cpus} vCPU${host.cpus === 1 ? "" : "s"}`, host.memoryMiB && `${host.memoryMiB} MiB`,
          host.execMs !== undefined && `${Math.round(host.execMs)} ms executing`, processSummary(host), host.cpuMs !== undefined && `${Math.round(host.cpuMs)} ms CPU`,
          host.maxRssKiB !== undefined && `${host.maxRssKiB} KiB peak RSS`];
        console.log(parts.filter(Boolean).join(" · "));
      }
      if (job.problem) console.log(job.problem);
      if (job.readerClosed) console.log(`The local reader of ${job.readerClosed.join(" and ")} closed. The job kept running and fabric logs ${job.id.slice(0, 12)} has its output.`);
      if ((job.state === "unknown" || job.state === "lost") && !job.problem?.includes("before retrying")) console.log("Check for side effects before retrying.");
      if (job.exitCode !== undefined) {
        const hint = job.exitCode ? ` Check fabric logs ${job.id.slice(0, 12)}.` : "";
        console.log(`Job exit ${job.exitCode}.${hint}`);
      }
      let output: Uint8Array = new Uint8Array();
      try { output = store.logs(job.id); } catch { /* Expired logs cannot explain the failure. */ }
      const network = isolatedNetworkFailure(job.network, job.state === "failed" || !!job.exitCode, output);
      if (network) console.log(network);
    }
  }
  return 0;
}

const jobFailure = 125;

async function waitForJob(positionals: string[], json: boolean, signal: AbortSignal) {
  if (positionals.length !== 1 || positionals[0] === "last") throw new UsageError("Use fabric wait JOB [--json] with the ID fabric submit printed.");
  using store = await readHistory(fabricHome());
  if (!store) throw new UsageError("No matching job.");
  let job = store.find(positionals[0]!);
  while (job.finished === undefined) {
    await delay(200, undefined, { signal });
    job = store.find(job.id);
  }
  const confirmed = job.exitCode !== undefined && (job.state === "succeeded" || job.state === "failed");
  const afterExit = job.state === "failed" && job.exitCode === 0;
  if (json) console.log(JSON.stringify(job));
  else if (afterExit) console.error(`fabric: job ${job.id} failed after the guest exited successfully. ${job.problem ?? ""}`);
  else if (!confirmed) console.error(`fabric: job ${job.id} ${job.state} without a guest exit status.${job.problem ? " " + job.problem : ""}`);
  else if (job.exitCode) console.error(`fabric: job ${job.id} exited ${job.exitCode}. Check fabric logs ${job.id.slice(0, 12)}.`);
  return confirmed && !afterExit ? job.exitCode! : jobFailure;
}
