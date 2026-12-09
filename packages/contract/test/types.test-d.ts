import type {
  GuestJob,
  JobOutcome,
  ProcessJob,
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
