import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { fabricHome } from "@fabric/provider/provider-identity";
import { mainModule } from "./build-dir.ts";
import { entryPath, readRecord, registry } from "./environment-store.ts";
import { submitTokenVariable } from "./jobs.ts";
import type { SubmitRegistration } from "./jobs.ts";
import { parseRunArgs } from "./run.ts";
import { UsageError } from "./usage.ts";

const usage = "Use fabric submit [run options] COMMAND [ARG ...] or fabric submit --env-name NAME -- COMMAND [ARG ...].";

async function childArguments(args: string[]) {
  if (args[0] === "--check") {
    const { parseCheck } = await import("./environment-check.ts");
    const { name, reportFd, recordFd } = parseCheck(args.slice(1));
    if (reportFd !== 2 || recordFd !== undefined) throw new UsageError("Drop --report-fd and --record-fd, and use fabric logs for a submitted check.");
    await readRecord(entryPath(await registry(fabricHome()), name));
    return ["env", "check", ...args.slice(1)];
  }
  if (args[0] === "--env-name") {
    const [, name, separator, ...command] = args;
    if (!name || separator !== "--" || !command.length) throw new UsageError(usage);
    await readRecord(entryPath(await registry(fabricHome()), name));
    return ["env", "exec", name, "--", ...command];
  }
  const parsed = parseRunArgs(args);
  if (parsed.help) throw new UsageError(`${usage} fabric help run lists the run options.`);
  const flags = args.slice(0, args.length - (parsed.request.command?.length ?? 0));
  if (parsed.dryRun || parsed.json) throw new UsageError("Use fabric run --dry-run to preview a submission.");
  if (parsed.stdin || flags.some(flag => ["--report-fd", "--record-fd"].some(name => flag === name || flag.startsWith(name + "=")))) {
    throw new UsageError("A submitted job has no terminal. Drop --stdin, --report-fd and --record-fd, and read its output with fabric logs.");
  }
  return ["run", ...args];
}

function registration(message: unknown, token: string): message is SubmitRegistration {
  if (typeof message !== "object" || message === null) return false;
  const { type, token: received, id } = message as Record<string, unknown>;
  return type === "fabric-submit-registered" && received === token && typeof id === "string" && /^[0-9a-f-]{36}$/.test(id);
}

/** Start a tracked job in a detached fabric process and print its ID once history holds it. */
export async function submitCommand(args: string[], signal: AbortSignal): Promise<number> {
  const command = await childArguments(args);
  signal.throwIfAborted();
  const token = randomUUID();
  const child = fork(mainModule, command, {
    stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true, execArgv: [],
    env: { ...process.env, [submitTokenVariable]: token },
  });
  const exited = new Promise<string>(resolve => {
    child.once("exit", (code, reason) => resolve(`exited (${reason ?? code})`));
    child.once("error", error => resolve(`failed (${error.message})`));
  });
  let failure: string | undefined;
  const registered = new Promise<string>((resolve, reject) => {
    child.on("message", message => {
      if (registration(message, token)) resolve(message.id);
      else if (message && typeof message === "object" && "token" in message && message.token === token &&
        "problem" in message && typeof message.problem === "string") failure = message.problem;
    });
    // The channel closes after the child's last message has arrived, so a closed channel means no registration came.
    child.once("disconnect", reject);
    child.once("error", reject);
  });
  const abort = addAbortListener(signal, () => child.kill("SIGTERM"));
  let id: string;
  try {
    id = await registered;
  } catch {
    const reason = await exited;
    if (failure && child.exitCode === 2) throw new UsageError(failure);
    throw new Error(`The submitted run ${reason} before it registered a job. ${failure ?? "Check fabric ps before submitting again."}`);
  } finally {
    abort[Symbol.dispose]();
  }
  if (child.connected) child.disconnect();
  child.unref();
  console.log(id);
  return 0;
}
