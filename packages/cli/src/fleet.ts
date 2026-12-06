import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { parseFleetJobJson } from "@fabric/contract";
import type { GuestJob } from "@fabric/contract";
import type { ScheduledJob } from "@fabric/client/provider-pool";
import { enrolledPool } from "./membership.ts";
import type { Command } from "./local.ts";
import { UsageError } from "./usage.ts";

const fleetGuest = (command: string, args: readonly string[]): GuestJob => ({ isolation: "guest", where: { kind: "any" }, command, args });

function jobsFromFile(text: string) {
  return text.split(/\r?\n/).flatMap((source, index) => {
    const line = source.trim();
    if (!line || line.startsWith("#")) return [];
    if (!line.startsWith("{")) return [fleetGuest("/bin/sh", ["-c", source])];
    const job = parseFleetJobJson(line);
    if (!job.ok) throw new UsageError(`Batch line ${index + 1} ${job.error.path}. ${job.error.message}`);
    if (job.value.mounts?.length || (job.value.memoryMiB ?? 64) < 64) {
      throw new UsageError(`Batch line ${index + 1} needs at least 64 MiB of RAM and no mounts.`);
    }
    return [job.value];
  });
}

function queueDeadline(value: string) {
  const match = /^(\d+)(ms|s|m)?$/.exec(value);
  const unit = match?.[2] ?? "s";
  const ms = Number(match?.[1]) * (unit === "ms" ? 1 : unit === "m" ? 60_000 : 1000);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new UsageError("--deadline needs a positive duration in ms, s, or m. A bare number is seconds.");
  }
  return ms;
}

function describe({ outcome }: ScheduledJob): string {
  switch (outcome.status) {
    case "done": return `exit ${outcome.exitCode}`;
    case "killed": return `killed ${outcome.signal}`;
    case "queued": return `queued · ${outcome.reason.map(item => `${item.name} (${item.state}): ${item.why}`).join(" · ")}`;
    case "lost":
    case "unknown": return `${outcome.status} · ${outcome.reason}`;
    case "refused": return `refused · ${outcome.reason.kind}`;
  }
}

export async function batchCommand(args: string[], signal: AbortSignal) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    deadline: { type: "string", default: "60s" }, json: { type: "boolean" },
  } });
  if (positionals.length !== 1 || !positionals[0]) throw new UsageError("Use fabric batch FILE [--deadline DURATION] [--json].");
  const deadlineMs = queueDeadline(values.deadline);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(positionals[0]));
  const jobs = jobsFromFile(text);
  if (!jobs.length) throw new UsageError("The batch file contains no jobs.");
  const pool = await enrolledPool();
  const started = performance.now();
  const results = await pool.schedule(jobs, { deadlineMs, signal });
  const elapsedMs = performance.now() - started;
  for (const job of results) {
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ type: "job", ...job })}\n`);
    } else {
      const { outcome, provider, refusals } = job;
      const finished = outcome.status === "done" || outcome.status === "killed" ? outcome : undefined;
      const receipt = finished?.receipt;
      const digest = finished?.stdout.replace(/\r?\n$/, "").split(/\r?\n/).at(-1);
      const proof = digest && /^[a-f0-9]{64}$/.test(digest) ? ` · sha256 ${digest}` : "";
      const ranOn = provider ? ` · ${provider.name}${receipt ? ` · ${receipt.backend.kind}` : ""}` : "";
      process.stdout.write(`#${job.index + 1} ${describe(job)}${ranOn}${proof}${receipt ? ` · receipt ${JSON.stringify(receipt)}` : ""}\n`);
      for (const refusal of refusals) process.stdout.write(`  ${refusal.name} (${refusal.state}): ${refusal.why}\n`);
    }
  }
  const queued = results.filter(job => job.outcome.status === "queued").map(job => job.index);
  const done = results.filter(job => job.outcome.status === "done" && job.outcome.exitCode === 0).length;
  const failed = results.length - done - queued.length;
  process.stdout.write(values.json
    ? `${JSON.stringify({ type: "summary", done, failed, queued, deadlineMs, elapsedMs })}\n`
    : `${done} done, ${failed} failed, ${queued.length} queued · ${(elapsedMs / 1000).toFixed(2)} s` +
      (queued.length ? ` · queue deadline ${values.deadline}, still queued ${queued.map(index => `#${index + 1}`).join(", ")}` : "") + "\n");
  return done === jobs.length ? 0 : 1;
}

export async function runFleet(command: Command, signal: AbortSignal, stdout: (chunk: Uint8Array) => void,
  stderr: (chunk: Uint8Array) => void, report: (line: string) => void) {
  const pool = await enrolledPool();
  const [job] = await pool.schedule([fleetGuest(command[0], command.slice(1))], { signal });
  if (!job) throw new Error("The scheduler returned no outcome.");
  const { outcome } = job;
  if (outcome.status === "done" || outcome.status === "killed") {
    stdout(Buffer.from(outcome.stdout));
    stderr(Buffer.from(outcome.stderr));
    report(`fabric: receipt ${JSON.stringify(outcome.receipt)}`);
    if (outcome.truncated.stdout || outcome.truncated.stderr) report("fabric: The provider truncated the captured output.");
  }
  if (outcome.status !== "done") report(`fabric: ${describe(job)}`);
  for (const refusal of job.refusals) report(`fabric: ${refusal.name} (${refusal.state}): ${refusal.why}`);
  return outcome.status === "done" ? outcome.exitCode : 1;
}
