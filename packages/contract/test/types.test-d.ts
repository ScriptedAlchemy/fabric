import type {
  GuestJob,
  JobOutcome,
  ProcessJob,
  JobOptions,
  JobResult,
  ProcessReceipt,
  Receipt,
  WorkspacePath,
} from "../src/index.ts";

declare const workspace: WorkspacePath;
declare const receipt: Receipt;
declare const processReceipt: ProcessReceipt;

const guest: GuestJob = { isolation: "guest", where: { kind: "any" }, command: "uname" };
const process: ProcessJob = {
  isolation: "process",
  where: { kind: "workspace", cwd: workspace },
  command: "cargo",
};

// @ts-expect-error A native process must run inside an owned workspace.
const outsideWorkspace: ProcessJob = { ...process, where: { kind: "here" } };

// @ts-expect-error A guest cannot be routed by a worktree.
const workspaceGuest: GuestJob = { ...guest, where: { kind: "workspace", cwd: workspace } };

// @ts-expect-error A completed job has an exit code, not a signal.
const exitAndSignal: JobOutcome = { status: "done", exitCode: 0, signal: "SIGTERM", stdout: "", stderr: "", truncated: { stdout: false, stderr: false }, receipt };

// @ts-expect-error A process receipt cannot contain guest observations.
const guestObservations: Receipt = { ...processReceipt, placement: { onlineCpus: 2, cpuList: "0-1", memoryMiB: 2048 } };

// @ts-expect-error A native process has no guest to mount an export into.
const processMount: ProcessJob = { ...process, mounts: [{ export: "fixtures", at: "/work", mode: "ro" }] };

const check: JobOptions = {
  image: "node:26", setup: { script: "ci/setup.sh", files: ["pnpm-lock.yaml"] }, caches: ["pnpm"],
  source: { git: "https://example.invalid/repo.git", commit: "0".repeat(40), repository: "." }, platform: "linux/arm64",
};

// @ts-expect-error A Git source names the commit.
const branch: JobOptions = { ...check, source: { git: "https://example.invalid/repo.git" } };

// @ts-expect-error A platform is one Fabric's guests run.
const platform: JobOptions = { ...check, platform: "linux/386" };

// @ts-expect-error Every result says why the job ended.
const silent: JobResult = { exitCode: 1, stdout: new Uint8Array(), stderr: new Uint8Array(), clipped: { stdout: false, stderr: false } };
