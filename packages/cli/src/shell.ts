import { writeSync } from "node:fs";
import { constants } from "node:os";
import { resolve } from "node:path/posix";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { discoveredWorkspace } from "@fabric/client/discovered-workspace";
import type { ProcessReceipt, ProviderId } from "@fabric/contract";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { discoverMembership } from "./enrollment.ts";
import { processMountRefusal } from "./mount-argument.ts";
import { reportDescriptor, shellUsage, UsageError } from "./usage.ts";
import { writeOutput } from "./output.ts";

const root = "/workspace";

function background(line: string) {
  if (!line.endsWith("&") || /[&|<>]&$/.test(line)) return false;
  let quote: string | undefined;
  let escaped = false;
  for (let i = 0; i < line.length - 1; i++) {
    const char = line[i];
    if (escaped) escaped = false;
    else if (char === "\\" && quote !== "'") escaped = true;
    else if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "#" && (i === 0 || /\s/.test(line.charAt(i - 1)))) return false;
  }
  return !quote && !escaped;
}

/** Routes workspace commands to their owners with this machine's enrollment and TLS identity, as fabric shell does. */
export async function enrolledWorkspaces(home?: string) {
  const { registry, client, enrollment, self } = await discoverMembership(home);
  const identity = await providerIdentity(home);
  if (identity.id !== enrollment.access.id) throw new Error("Local TLS identity does not match enrollment");
  return { registry, enrollment, session: discoveredWorkspace({ registry, client, identity, self }) };
}

type ShellResult ={ code: number; receipt?: ProcessReceipt };

type BackgroundJob = {
  id: number;
  cwd: string;
  command: string;
  controller: AbortController;
  result: Promise<ShellResult>;
  outcome?: ShellResult;
};

export async function shellCommand(args: string[]) {
  if (args.some(argument => argument === "--mount" || argument.startsWith("--mount="))) {
    throw new UsageError(processMountRefusal);
  }
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      cwd: { type: "string", default: root },
      cpus: { type: "string" },
      "report-fd": { type: "string" },
      help: { type: "boolean", short: "h" },
    } }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (values.help) {
    console.log(`Usage\n${shellUsage}`);
    return 0;
  }
  const cpus = values.cpus === undefined ? undefined : Number(values.cpus);
  if (cpus !== undefined && (!/^\d+$/.test(values.cpus ?? "") || !Number.isSafeInteger(cpus) || cpus < 1)) {
    throw new UsageError("--cpus must be a positive integer");
  }
  const reportFd = reportDescriptor(values["report-fd"]);
  if (!values.cwd.startsWith("/")) throw new UsageError("--cwd requires an absolute workspace path");

  const { registry, enrollment, session } = await enrolledWorkspaces().catch(error => {
    throw new Error("Could not discover Fabric membership. Start this machine with fabric up or fabric join and use its FABRIC_HOME.", { cause: error });
  });
  const jobs = new Map<number, BackgroundJob>();
  const pending = new Map<ProviderId, Promise<ShellResult>>();
  const stop = new AbortController();
  let outputFailed = false;
  let cwd = resolve(values.cwd), foreground: AbortController | undefined, nextId = 0, status = 0;

  const diagnostic = (error: unknown) => process.stderr.write(`fabric: ${error instanceof Error ? error.message : String(error)}\n`);
  const interrupt = () => foreground?.abort();
  const terminate = () => { stop.abort(); rl.close(); };
  const roots = () => [...registry.owners().keys()].sort();

  async function run(command: string, controller: AbortController, path: string, queued?: (name: string) => void): Promise<ShellResult> {
    const signal = AbortSignal.any([controller.signal, stop.signal]);
    try {
      await registry.refresh();
      signal.throwIfAborted();
      const { target, name } = session.owner(path);
      const previous = pending.get(target.id);
      const task = (async () => {
        if (previous) {
          await previous.catch(() => {});
          signal.throwIfAborted();
          await registry.refresh();
          if (session.owner(path).target.id !== target.id) throw new Error(`Workspace ownership changed for ${path}. Submit the command again.`);
        }
        const outcome = await session.run(path, "/bin/sh", ["-c", command], {
          signal, ...(cpus === undefined ? {} : { cpus }),
          onEvent(event) {
            if (event.type === "output") return writeOutput(process[event.stream], event.data, signal).catch(error => {
              // Peer observers cannot stop jobs by rejecting. A failed destination belongs to the
              // whole shell; a user cancelling this command must leave the other jobs usable.
              if (!signal.aborted) {
                outputFailed = true;
                stop.abort(error);
                rl.close();
              }
              throw error;
            });
          },
        });
        if (outcome.status !== "done" && outcome.status !== "killed") {
          throw new Error(typeof outcome.reason === "string" ? outcome.reason : outcome.reason.kind);
        }
        const { receipt } = outcome;
        if (receipt.kind !== "process") throw new Error("Expected a workspace process receipt");
        if (reportFd !== undefined) writeSync(reportFd, `fabric: receipt ${JSON.stringify(receipt)}\n`);
        if (outcome.status === "done") return { code: outcome.exitCode, receipt };
        const number = Object.entries(constants.signals).find(([name]) => name === outcome.signal)?.[1];
        return { code: number === undefined ? 1 : 128 + number, receipt };
      })();
      pending.set(target.id, task);
      queued?.(name);
      try { return await task; }
      finally { if (pending.get(target.id) === task) pending.delete(target.id); }
    } catch (error) {
      if (signal.aborted) return { code: outputFailed ? 1 : 130 };
      diagnostic(error);
      return { code: 1 };
    }
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  // The iterator buffers lines from its creation. Piped input can end while the shell is still finding its first
  // workspace, and an iterator made after that would wait for lines already gone.
  const lines = rl[Symbol.asyncIterator]();
  function prompt() {
    if (!rl.terminal) return;
    let owner;
    try { owner = session.owner(cwd).name; } catch {}
    rl.setPrompt(owner ? `${cwd.split("/")[2]}@${owner}:${cwd}$ ` : `${cwd}$ `);
    rl.prompt();
  }

  async function cd(destination: string) {
    const next = resolve(cwd, destination);
    if (next !== root) {
      await registry.refresh();
      session.owner(next);
      if (next.split("/").length > 3) {
        foreground = new AbortController();
        const { code } = await run(":", foreground, next);
        if (code) return code;
      }
    }
    cwd = next;
    return 0;
  }

  async function line(command: string) {
    if (!command || command.startsWith("#")) return status;
    if (command === "pwd") { console.log(cwd); return 0; }
    if (command === "workspaces") {
      await registry.refresh();
      for (const name of roots()) console.log(name);
      return 0;
    }
    const change = /^cd(?:\s+(?:"([^"]*)"|'([^']*)'|([^\s'";|&$<>`]+)))?$/.exec(command);
    if (change) return cd(change[1] ?? change[2] ?? change[3] ?? root);
    if (command === "jobs") {
      for (const job of jobs.values()) console.log(`[${job.id}] ${job.outcome?.code ?? "running"} ${job.cwd} ${job.command}`);
      return 0;
    }
    const control = /^(wait|kill)(?:\s+%(\d+))?$/.exec(command);
    if (control) {
      const selected = control[2] === undefined ? undefined : jobs.get(Number(control[2]));
      if (control[2] && !selected) throw new Error("Unknown job");
      if (control[1] === "kill") {
        if (!selected) throw new Error("Use kill %JOB");
        selected.controller.abort();
        return 0;
      }
      const chosen = selected ? [selected] : [...jobs.values()];
      const results = await Promise.all(chosen.map(job => job.result));
      for (const job of chosen) {
        jobs.delete(job.id);
        if (rl.terminal && job.outcome) {
          const { code, receipt } = job.outcome;
          const location = receipt
            ? `${receipt.provider.name}  process (native, user ${receipt.backend.user})  ${(receipt.timings.execMs / 1000).toFixed(1)} s`
            : job.cwd;
          console.log(`[${job.id}] exit ${code}  ${location}`);
        }
      }
      return results.find(({ code }) => code !== 0)?.code ?? 0;
    }

    const controller = new AbortController();
    if (!background(command)) {
      foreground = controller;
      return (await run(command, controller, cwd)).code;
    }
    const id = ++nextId;
    const job: BackgroundJob = {
      id, cwd, controller, command: command.slice(0, -1).trim(),
      result: run(command.slice(0, -1).trim(), controller, cwd, name => {
        if (rl.terminal) console.log(`[${id}] ${name}`);
      }).then(outcome => { job.outcome = outcome; return outcome; }),
    };
    jobs.set(id, job);
    return 0;
  }

  rl.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    if (cwd !== root) status = await cd(cwd);
    if (status) return status;
    if (rl.terminal) {
      const summary = roots().map(name => {
        try { return `${name} on ${session.owner(`${root}/${name}`).name}`; }
        catch { return `${name} (unavailable or ambiguous)`; }
      });
      console.log(`${enrollment.fabricName} · workspaces: ${summary.join(" · ") || "(none)"}`);
      console.log("Each line runs as /bin/sh -c on the workspace owner's machine, as that machine's user.");
      console.log("This shell remembers the directory and background jobs. Shell variables, terminal state and files stay on each machine.");
    }
    prompt();
    for await (const input of { [Symbol.asyncIterator]: () => lines }) {
      if (stop.signal.aborted) break;
      if (input.trim() === "exit") return status;
      try { status = await line(input.trim()); }
      catch (error) { diagnostic(error); status = 1; }
      foreground = undefined;
      prompt();
    }
    const results = await Promise.all([...jobs.values()].map(job => job.result));
    return outputFailed ? 1 : stop.signal.aborted ? 143 : status || results.find(({ code }) => code !== 0)?.code || 0;
  } finally {
    stop.abort();
    rl.close();
    await Promise.all([...jobs.values()].map(job => job.result));
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}
