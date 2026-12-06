import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { ServerOptions as TlsOptions } from "node:https";
import { once } from "node:events";
import { realpath, stat } from "node:fs/promises";
import { availableParallelism, constants, hostname, userInfo } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { captureOutput } from "@fabric/contract";
import type { ProcessReceipt } from "@fabric/contract";
import type { ComputeServerOptions } from "./provider-http.ts";
import { createComputeServer } from "./provider-http.ts";

import type { ComputeJob } from "./provider-http.ts";
import { field } from "./wire.ts";

type WorkspaceAccess =
  | { token: string; membership?: never; startGuest?: never }
  | { membership: NonNullable<ComputeServerOptions["membership"]>; startGuest: ComputeServerOptions["startJob"]; token?: never };

export type WorkspaceServerOptions = WorkspaceAccess & {
  providerId?: string;
  name?: string;
  workspaces: Readonly<Record<string, string>>;
  cpus?: number;
  concurrency?: number;
  maxSeconds?: number;
  tls?: TlsOptions;
  allowOrigins?: readonly string[];
  maxMemoryMiB?: number;
  memoryBudgetMiB?: number;
  memoryLimitMiB?: number;
  memoryHeadroomMiB?: number;
  guestBackends?: ComputeServerOptions["guestBackends"];
  files?: ComputeServerOptions["files"];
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
type ProcessOutput = { encoding: "utf8"; send(stream: Stream, data: string): void | Promise<void> } |
  { encoding: "bytes"; send(stream: Stream, data: Buffer): Promise<void> };

async function runInWorkspace(job: Pick<ComputeJob, "command"> & {
  args?: readonly string[] | undefined;
  env?: Readonly<Record<string, string | undefined>> | string[] | undefined;
  input?: ComputeJob["input"];
}, { cwd, signal, env, output, started }: {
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
    if (output.encoding === "utf8") {
      for await (const text of child[stream].setEncoding("utf8") as AsyncIterable<string>) await output.send(stream, text);
    } else {
      for await (const data of child[stream] as AsyncIterable<Buffer>) await output.send(stream, data);
    }
  });
  child.stdin.on("error", () => {});
  const input = typeof job.input === "string" ? job.input : job.input && Buffer.from(job.input.base64, "base64");
  child.stdin.end(input);

  let escalation: ReturnType<typeof setTimeout> | undefined;
  let requestedStop = false;
  const cancel = () => {
    requestedStop = signalGroup(child, "SIGTERM") && child.exitCode === null && child.signalCode === null;
    escalation = setTimeout(() => signalGroup(child, "SIGKILL"), 500);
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

export async function createWorkspaceServer({ token, membership, startGuest, providerId, name = hostname(), workspaces, cpus = availableParallelism(),
  concurrency = 1, maxSeconds = 3600, maxMemoryMiB = 2048, memoryBudgetMiB, memoryLimitMiB, memoryHeadroomMiB,
  tls, allowOrigins, guestBackends, files }: WorkspaceServerOptions) {
  if (process.platform === "win32") throw new Error("Workspace members require POSIX process groups");
  if (![cpus, concurrency, maxSeconds].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError("cpus, concurrency and maxSeconds must be positive integers");
  }
  if (!workspaces || typeof workspaces !== "object" || Array.isArray(workspaces) || (!membership && !Object.keys(workspaces).length)) {
    throw new TypeError("Configure at least one named workspace mount");
  }
  const roots = new Map(await Promise.all(Object.entries(workspaces).map(async ([workspace, mount]): Promise<[string, string]> => {
    if (!workspaceName.test(workspace) || typeof mount !== "string" || !isAbsolute(mount)) {
      throw new TypeError("Workspace names must consist of letters, digits, dots, underscores or dashes, with absolute mount paths");
    }
    const root = await realpath(mount);
    if (!(await stat(root)).isDirectory()) throw new TypeError(`Workspace ${workspace} must be a directory`);
    return [workspace, root];
  })));
  const env = Object.fromEntries(["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR"]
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

  return createComputeServer({
    ...(membership ? { membership } : { token }), ...(files && { files }), tls, allowOrigins, host: { name, cores: cpus },
    legacyIsolation: startGuest ? "guest" : "process",
    ...(guestBackends && { guestBackends }),
    limits: { maxCpus: cpus, concurrency, maxSeconds, maxMemoryMiB,
      ...(memoryBudgetMiB !== undefined && { memoryBudgetMiB }), ...(memoryLimitMiB !== undefined && { memoryLimitMiB }),
      ...(memoryHeadroomMiB !== undefined && { memoryHeadroomMiB }) },
    capabilities: async () => ({ backend: "workspace", host: name, workspaces: [...roots.keys()] }),
    startJob: startGuest ?? (async (job, { signal, onEvent }) => {
      if (job.user !== undefined) {
        throw new TypeError("Workspace commands run as the provider's configured user");
      }
      const cwd = await workspaceCwd(job.cwd);
      const result = await runInWorkspace(job, { cwd, signal, env, output: {
        encoding: "utf8", send: (stream, data) => onEvent({ type: "output", stream, data }),
      } });
      signal.throwIfAborted();
      return { exitCode: result.signal ? 128 + constants.signals[result.signal] : result.code, signal: result.signal ?? null };
    }),
    ...(providerId !== undefined && { workspaceStream: { providerId, async prepare(job, id, provider) {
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
          output: { encoding: "bytes", async send(stream, data) {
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
          decided: { provider: "workspace-owner", backend: "provider-rule" } };
        const captured = output.finish();
        return result.signal
          ? { status: "killed", signal: result.signal, receipt, ...captured }
          : { status: "done", exitCode: result.code, receipt, ...captured };
      };
    } } }),
  });
}

