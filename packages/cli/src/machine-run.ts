import type { JobOptions, JobResult, Outcome } from "@fabric/contract";
import { createFabric } from "./sdk.ts";
import type { CommandResult } from "./sdk.ts";

/** What a call needs, of what `run()` can do today. Relative paths start at the file that names the machine. */
export type MachineOptions = Pick<JobOptions, "image" | "platform" | "cpus" | "memoryMiB" | "env" | "cwd" | "user" | "network" |
  "inputs" | "timeout" | "deadline" | "onStdout" | "onStderr" | "signal"> & {
  /** A project directory to copy into each job. No files when absent, because every call would copy them again. */
  readonly source?: string | false;
};
export type Run = (command: readonly [string, ...string[]], options: MachineOptions & { readonly source: string | false; readonly stdin: readonly Uint8Array[] }) => Promise<JobResult>;

export function outcome({ settled, diagnostics }: Pick<CommandResult, "settled" | "diagnostics">): Outcome {
  switch (settled?.state) {
    case "succeeded": return "passed";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
    // The CLI ended before it recorded a job, or no machine admitted it.
    case undefined: case "refused": case "queued": return "refused";
    // `run()` records a timeout as lost, and only the line it ends with names the cause.
    default: return /^fabric: lost · Provider reported failure.*: Job exceeded /m.test(diagnostics) ? "timed-out" : "machine-lost";
  }
}

const lastLines = (text: string) => text.trim().split("\n").slice(-3).join("\n");

/** One command on any machine of the fleet that has room. */
export const fleetRun: Run = async ([file, ...args], { source, deadline = "24h", ...options }) => {
  await using fabric = createFabric();
  const result = await fabric.run(file, args, { ...options, project: source, deadline, placement: "fleet" });
  const { id, exitCode, stdout, stderr, clipped, settled } = result;
  const ended = outcome(result);
  return {
    ...(id && { id }), outcome: ended, exitCode, stdout, stderr, clipped,
    ...(settled?.provider && { machine: settled.provider }),
    ...(ended !== "passed" && { reason: lastLines(ended === "failed" ? stderr.toString() : "") || lastLines(result.diagnostics) || `The job ended as ${ended}.` }),
  };
};
