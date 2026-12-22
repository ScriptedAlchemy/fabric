import type { GuestNetwork } from "./types.ts";

/** What a caller asks of one job and hears back: a command, in an environment, on a machine that has room. */

/** Why a job ended. A caller never has to guess whether a failure is the command's own. */
export const outcomes = [
  /** The command exited 0. */
  "passed",
  /** The command exited with another status, or a signal that nobody here sent ended it. */
  "failed",
  "timed-out",
  "cancelled",
  /** The job used more memory than its ceiling, or its machine ended it to save the others. */
  "out-of-memory",
  /**
   * The command failed while the job's disk was full. The disk is sampled, so a short moment without space can go
   * unseen and leave `failed`.
   */
  "out-of-disk",
  /** The setup failed, so the command never started. */
  "setup-failed",
  /** The machine or its guest went away. The command may have run. Fabric never starts it again. */
  "machine-lost",
  /** No machine can ever run the job as asked. */
  "refused",
] as const;
export type Outcome = typeof outcomes[number];

/**
 * A script that installs what jobs need. It runs once for its content, its files and the image, as root and with network,
 * and later jobs start on what it changed. It sees nothing but its files.
 */
export interface JobSetup {
  /** A path relative to the source, or to the submitter's project when the job has no source. */
  readonly script: string;
  /** Paths and patterns of the files the script depends on, such as lockfiles. */
  readonly files?: readonly string[];
}

/** A commit the machine fetches from its remote. */
export interface GitSource {
  readonly git: string;
  readonly commit: string;
  /** A clone on the submitter that has the commit. What the remote lacks travels from it. */
  readonly repository?: string;
  /**
   * Also bring the commits behind this one, without their old files: enough for `git log` and `git merge-base`. `base` is
   * the full name of a commit to compare with, never a branch: the submitter resolves it, for example to the tip of the
   * target branch. Its files and those of the merge base come too, for `git diff base...HEAD`.
   */
  readonly history?: boolean | { readonly base: string };
}

export type JobSink = (bytes: Uint8Array) => void | Promise<void>;

export interface JobOptions {
  /** A tag, or REPOSITORY@sha256:DIGEST to stay on one image. */
  readonly image?: string;
  readonly setup?: string | JobSetup;
  /**
   * Named folders that jobs of one project share on a machine. A job starts with what was last kept and changes only its
   * own copy.
   */
  readonly caches?: readonly string[];
  /** Keep what this job left in its caches if it passes. Never set it for code that others must not trust. */
  readonly keepCaches?: boolean;
  /** A project directory to copy, a commit, or no files at all. The current project when absent. */
  readonly source?: string | GitSource | false;
  readonly platform?: "linux/arm64" | "linux/amd64";
  /** Ceilings. What a job does not use stays with the others. */
  readonly cpus?: number;
  readonly memoryMiB?: number;
  readonly diskMiB?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly user?: string;
  readonly network?: GuestNetwork;
  /** Files the job reads at /fabric/inputs/NAME and cannot change. Its setup does not see them. */
  readonly inputs?: Readonly<Record<string, string>>;
  /**
   * Files, relative to the source, to bring back. Those that exist come back after every ending in which the machine is
   * still there, so a failed test run returns its report. A command that exited 0 without one of them has failed.
   */
  readonly outputs?: readonly string[];
  /** How long the command may run, such as 30m. */
  readonly timeout?: string;
  /** How long the job may wait for a machine with room. Without it the job waits until it is cancelled. */
  readonly deadline?: string;
  /** Keep running when the submitter goes away. */
  readonly detached?: boolean;
  readonly stdin?: string | Uint8Array;
  readonly onStdout?: JobSink;
  readonly onStderr?: JobSink;
  /** Hears why the job waits, once for each new reason. */
  readonly onWait?: (why: string) => void;
  readonly signal?: AbortSignal;
}

export interface JobResult {
  /** Unset only when the job was refused before it was recorded. */
  readonly id?: string;
  readonly outcome: Outcome;
  /** One sentence for people. Always set unless the job passed. */
  readonly reason?: string;
  /** The machine that ran the command, or may have. */
  readonly machine?: string;
  /** The command's own status, when it is known. */
  readonly exitCode: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  /** Whether the collected output was cut. The sinks get all of it. */
  readonly clipped: { readonly stdout: boolean; readonly stderr: boolean };
  /** Where the outputs are on the submitter, and which of them the job did not make. */
  readonly outputs?: { readonly directory: string; readonly files: readonly string[]; readonly missing: readonly string[] };
}
