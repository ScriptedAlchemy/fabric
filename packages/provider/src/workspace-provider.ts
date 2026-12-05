import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { ServerOptions as TlsOptions } from "node:https";
import { once } from "node:events";
import { realpath, stat } from "node:fs/promises";
import { availableParallelism, constants, hostname } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createComputeServer } from "./provider-http.ts";

import type { Job, JobContext, JobOutcome } from "./contract-pending.ts";
import { field } from "./wire.ts";

export interface WorkspaceServerOptions {
  token: string;
  name?: string;
  workspaces: Readonly<Record<string, string>>;
  cpus?: number;
  concurrency?: number;
  maxSeconds?: number;
  tls?: TlsOptions;
}

const workspaceName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const workspacePath = /^\/workspace\/([^/]+)(?:\/(.*))?$/s;

function contains(root: string, path: string) {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, signal); }
  catch (error) { if (field(error, "code") !== "ESRCH") throw error; }
}

async function runInWorkspace(job: Job, { cwd, signal, onEvent, env }:
  Pick<JobContext, "signal" | "onEvent"> & { cwd: string; env: NodeJS.ProcessEnv }): Promise<JobOutcome> {
  signal.throwIfAborted();
  const child = spawn(job.command, job.args, {
    cwd, env: { ...env, ...Object.fromEntries(Object.entries<string>(job.env ?? {})), PWD: cwd }, detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  const output: ("stdout" | "stderr")[] = ["stdout", "stderr"];
  for (const stream of output) {
    child[stream].setEncoding("utf8");
    child[stream].on("data", (data: string) => onEvent({ type: "output", stream, data }));
  }
  child.stdin.on("error", () => {});
  const input = typeof job.input === "string" ? job.input : job.input && Buffer.from(job.input.base64, "base64");
  child.stdin.end(input);

  let escalation: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    signalGroup(child, "SIGTERM");
    escalation = setTimeout(() => signalGroup(child, "SIGKILL"), 500);
    escalation.unref();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // The child process close event emits its exit code and terminating signal.
    const [code, exitSignal] = await closed as [number, null] | [null, NodeJS.Signals];
    signal.throwIfAborted();
    return { exitCode: code ?? 128 + constants.signals[exitSignal], signal: exitSignal };
  } finally {
    signal.removeEventListener("abort", cancel);
    clearTimeout(escalation);
    signalGroup(child, "SIGKILL");
  }
}

export async function createWorkspaceServer({ token, name = hostname(), workspaces, cpus = availableParallelism(),
  concurrency = 1, maxSeconds = 3600, tls }: WorkspaceServerOptions) {
  if (process.platform === "win32") throw new Error("Workspace members require POSIX process groups");
  if (![cpus, concurrency, maxSeconds].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError("cpus, concurrency and maxSeconds must be positive integers");
  }
  if (!workspaces || typeof workspaces !== "object" || Array.isArray(workspaces) || !Object.keys(workspaces).length) {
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

  return createComputeServer({
    token, tls, host: { name, cores: cpus }, limits: { maxCpus: cpus, concurrency, maxSeconds },
    capabilities: async () => ({ backend: "workspace", host: name, workspaces: [...roots.keys()] }),
    async startJob(job, { signal, onEvent }) {
      if (job.user !== undefined) {
        throw new TypeError("Workspace commands run as the provider's configured user");
      }
      const [, workspace, suffix = ""] = workspacePath.exec(job.cwd ?? "") ?? [];
      const root = workspace === undefined ? undefined : roots.get(workspace);
      if (!root) throw new Error(`No configured workspace for ${job.cwd ?? "an unspecified directory"}`);
      const path = resolve(root, suffix);
      if (!contains(root, path)) throw new Error(`Working directory is outside workspace ${workspace}`);
      const cwd = await realpath(path);
      if (!contains(root, cwd)) throw new Error(`Working directory is outside workspace ${workspace}`);
      return runInWorkspace(job, { cwd, signal, onEvent, env });
    },
  });
}
