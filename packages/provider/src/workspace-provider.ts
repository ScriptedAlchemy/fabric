import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { ServerOptions as TlsOptions } from "node:https";
import { once } from "node:events";
import { realpath, stat } from "node:fs/promises";
import { availableParallelism, hostname, userInfo } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { captureOutput } from "@fabric/contract";
import type { ProcessJob, ProcessReceipt } from "@fabric/contract";
import type { JobServerOptions } from "./job-server.ts";
import { createJobServer } from "./job-server.ts";

import { field } from "@fabric/contract/wire";

export interface WorkspaceServerOptions {
  membership: JobServerOptions["membership"];
  providerId: string;
  tls: TlsOptions;
  startGuest?: JobServerOptions["startGuest"];
  name?: string;
  workspaces: Readonly<Record<string, string>>;
  cpus?: number;
  maxJobCpus?: number;
  concurrency?: number;
  maxSeconds?: number;
  allowOrigins?: readonly string[];
  maxMemoryMiB?: number;
  memoryBudgetMiB?: number;
  memoryFloorMiB?: number;
  readAvailableMemoryMiB?: JobServerOptions["readAvailableMemoryMiB"];
  guestBackends?: JobServerOptions["guestBackends"];
  files?: JobServerOptions["files"];
  roots?: JobServerOptions["roots"];
};

const workspaceName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const workspacePath = /^\/workspace\/([^/]+)(?:\/(.*))?$/s;

function contains(root: string, path: string) {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.pid === undefined) return false;
  try { return process.kill(-child.pid, signal); }
  catch (error) { if (field(error, "code") !== "ESRCH") throw error; }
  return false;
}

type Stream = "stdout" | "stderr";
type ProcessOutput = { send(stream: Stream, data: Buffer): Promise<void> };

/**
 * How long a cancelled or timed-out process group has between SIGTERM and SIGKILL. A process that handles SIGTERM
 * needs to be scheduled to run its handler, and the hosts this runs on carry a load average of 20 to 50. At 500 ms a
 * test process that writes one file on SIGTERM was killed first, once, inside a full suite on the Acer.
 */
export const terminationGraceMs = 5_000;

export async function runInWorkspace(job: ProcessJob, { cwd, signal, env, output, started }: {
  cwd: string; signal: AbortSignal; env: NodeJS.ProcessEnv; output: ProcessOutput; started?(): void;
}) {
  signal.throwIfAborted();
  const child = spawn(job.command, job.args, {
    cwd, env: { ...env, ...Object.fromEntries(Object.entries(job.env ?? {})), PWD: cwd }, detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  if (started) child.once("spawn", started);
  const outputDrained = (["stdout", "stderr"] as const).map(async stream => {
    for await (const data of child[stream] as AsyncIterable<Buffer>) await output.send(stream, data);
  });
  child.stdin.on("error", () => {});
  const input = typeof job.input === "string" ? job.input : job.input && Buffer.from(job.input.base64, "base64");
  child.stdin.end(input);

  let escalation: ReturnType<typeof setTimeout> | undefined;
  let requestedStop = false;
  const cancel = () => {
    requestedStop = signalGroup(child, "SIGTERM") && child.exitCode === null && child.signalCode === null;
    escalation = setTimeout(() => signalGroup(child, "SIGKILL"), terminationGraceMs);
    escalation.unref();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // The child process close event emits its exit code and terminating signal.
    const [exit] = await Promise.all([closed, ...outputDrained] as const);
    const [code, exitSignal] = exit as [number, null] | [null, NodeJS.Signals];
    if (exitSignal || requestedStop) return { signal: exitSignal ?? "SIGTERM" } as const;
    return { code } as const;
  } finally {
    signal.removeEventListener("abort", cancel);
    clearTimeout(escalation);
    signalGroup(child, "SIGKILL");
  }
}

export async function createWorkspaceServer({ membership, startGuest, providerId, name = hostname(), workspaces, cpus = availableParallelism(),
  maxJobCpus = cpus, concurrency = 1, maxSeconds = 3600, maxMemoryMiB = 2048, memoryBudgetMiB,
  tls, allowOrigins, guestBackends, files, roots: guestRoots, memoryFloorMiB, readAvailableMemoryMiB }: WorkspaceServerOptions) {
  if (process.platform === "win32") throw new Error("Workspace members require POSIX process groups");
  if (![cpus, maxJobCpus, concurrency, maxSeconds].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError("cpus, maxJobCpus, concurrency and maxSeconds must be positive integers");
  }
  if (!workspaces || typeof workspaces !== "object" || Array.isArray(workspaces)) {
    throw new TypeError("Configure named workspace mounts");
  }
  const roots = new Map(await Promise.all(Object.entries(workspaces).map(async ([workspace, mount]): Promise<[string, string]> => {
    if (!workspaceName.test(workspace) || typeof mount !== "string" || !isAbsolute(mount)) {
      throw new TypeError("Workspace names must consist of letters, digits, dots, underscores or dashes, with absolute mount paths");
    }
    const root = await realpath(mount);
    if (!(await stat(root)).isDirectory()) throw new TypeError(`Workspace ${workspace} must be a directory`);
    return [workspace, root];
  })));
  const env = Object.fromEntries(["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "FABRIC_HOME"]
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));

  async function workspaceCwd(path: string | undefined) {
    const [, workspace, suffix = ""] = workspacePath.exec(path ?? "") ?? [];
    const root = workspace === undefined ? undefined : roots.get(workspace);
    if (!root) throw new Error(`No configured workspace for ${path ?? "an unspecified directory"}`);
    const target = resolve(root, suffix);
    if (!contains(root, target)) throw new Error(`Working directory is outside workspace ${workspace}`);
    const cwd = await realpath(target);
    if (!contains(root, cwd)) throw new Error(`Working directory is outside workspace ${workspace}`);
    return cwd;
  }

  return createJobServer({
    membership, providerId, ...(files && { files }), ...(guestRoots && { roots: guestRoots }), tls, allowOrigins, host: { name, cores: cpus },
    ...(guestBackends && { guestBackends }),
    ...(readAvailableMemoryMiB && { readAvailableMemoryMiB }),
    limits: { maxCpus: maxJobCpus, cpuBudget: cpus, concurrency, maxSeconds, maxMemoryMiB,
      ...(memoryBudgetMiB !== undefined && { memoryBudgetMiB }),
      ...(memoryFloorMiB !== undefined && { memoryFloorMiB }) },
    ...(startGuest && { startGuest }),
    workspaceStream: { async prepare(job, id, provider, transfer) {
      const cwd = await workspaceCwd(job.where.cwd);
      const backend = { kind: "process", cost: "host-user", user: userInfo().username } as const;
      return async (signal, send) => {
        const output = captureOutput();
        let startedAt = performance.now();
        const result = await runInWorkspace(job, {
          cwd, signal, env, started() {
            startedAt = performance.now();
            send({ type: "accepted", job: id, provider });
          },
          output: { async send(stream, data) {
            output.append(stream, data);
            const chunkBytes = 48 * 1024;
            for (let offset = 0; offset < data.length; offset += chunkBytes) {
              await send({ type: "output", stream, chunk: { base64: data.subarray(offset, offset + chunkBytes).toString("base64") } });
            }
          } },
        });
        send({ type: "stopped" });
        const receipt: ProcessReceipt = { kind: "process", job: id, provider: { id: provider, name }, backend,
          cwd: job.where.cwd, timings: { queuedMs: 0, bootMs: 0, execMs: performance.now() - startedAt, stopMs: 0 },
          decided: { provider: "workspace-owner", backend: "provider-rule" }, transfers: [transfer] };
        const captured = output.finish();
        return result.signal
          ? { status: "killed", signal: result.signal, receipt, ...captured }
          : { status: "done", exitCode: result.code, receipt, ...captured };
      };
    } },
  });
}

