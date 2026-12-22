import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fabricHome } from "@fabric/provider/provider-identity";
import { errorMessage, field } from "@fabric/contract/wire";
import { mainModule } from "./build-dir.ts";
import { active, EnvironmentOutcomeUnknown, EnvironmentRefused, guestSession, interruptedSession, recoverSession, requestEnvironment, runningProviders, serveEnvironment, stopSession } from "./environment-session.ts";
import { holdStopped } from "./live-span.ts";
import { catalogLock, createEntry, entries, entryPath, liveSource, operationLock, parseConfig, present, readRecord, reclaimStaging, registry, removeEntry, requireLock, workspaceDirectory, workspaceFile, writeWorkspaceFile } from "./environment-store.ts";
import type { EnvironmentRecord } from "./environment-store.ts";
import { shellTerminal } from "./environment-terminal.ts";
import { parseForward } from "./environment-forward.ts";
import { environmentTask, parseTaskSource } from "./environment-task.ts";
import { writeOutput } from "./output.ts";
import { worktreeIdentity } from "./git-workspace.ts";
import { developmentProfile, projectConfig } from "./project-profile.ts";
import { projectDirectory } from "./project.ts";
import { history } from "./jobs.ts";
import { claimActorDispatch, refuseActorDispatch } from "./sdk-actor.ts";
import { duration, environmentUsage, recordDescriptor, reportDescriptor, UsageError } from "./usage.ts";

function count(args: string[], n: number) {
  if (args.length !== n) throw new UsageError(environmentUsage);
}

async function startSession(directory: string, record: EnvironmentRecord, signal: AbortSignal) {
  if (active(directory)) {
    await requestEnvironment(directory, record.id, "ready", signal);
    return;
  }
  if (await recoverSession(fabricHome(), directory, record, "start")) {
    process.stderr.write(`fabric: Released the interrupted session for ${record.name}. Starting a fresh guest without replaying commands.\n`);
  }
  signal.throwIfAborted();
  const child = fork(mainModule, ["env", "_serve", record.name, record.id], {
    stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true, execArgv: [],
  });
  const exit = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  child.once("error", error => { ready.reject(error); exit.resolve(); });
  child.once("exit", (code, reason) => {
    ready.reject(new Error(`Environment ${record.name} exited during startup (${reason ?? code}). Check fabric env list.`));
    exit.resolve();
  });
  child.on("message", message => {
    const waiting = field(message, "waiting");
    if (message === "ready") ready.resolve();
    else if (typeof waiting === "string") process.stderr.write(`fabric: Waiting for capacity to start ${record.name}. ${waiting}.\n`);
    else ready.reject(new Error(typeof message === "string" ? message : "Invalid environment startup response."));
  });
  const interrupt = () => { child.kill("SIGTERM"); };
  using abort = addAbortListener(signal, interrupt);
  try {
    await ready.promise;
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => child.send("adopt", error => error ? reject(error) : resolve()));
    signal.throwIfAborted();
    child.unref();
  } catch (error) {
    interrupt();
    await exit.promise;
    throw error;
  } finally {
    if (child.connected) child.disconnect();
  }
}

async function worker(path: string, id: string, signal: AbortSignal) {
  if (!process.send || !process.connected) throw new UsageError("Use fabric env start NAME.");
  const orphan = new AbortController();
  const disconnected = () => orphan.abort(new Error("The environment starter disconnected."));
  const notify = (message: string | { waiting: string }) => {
    if (process.connected) process.send?.(message, error => { if (error) disconnected(); });
  };
  process.once("disconnect", disconnected);
  process.once("message", message => { if (message === "adopt") process.removeListener("disconnect", disconnected); });
  try {
    const record = await readRecord(path);
    await serveEnvironment(path, id, AbortSignal.any([signal, orphan.signal]),
      stop => guestSession(fabricHome(), path, record, stop, waiting => notify({ waiting })), () => notify("ready"));
  } catch (error) {
    notify(errorMessage(error));
    throw error;
  } finally {
    process.removeListener("disconnect", disconnected);
    if (process.connected) process.disconnect?.();
  }
  return 0;
}

async function createEnvironment(args: string[], directory: string, signal: AbortSignal, dev?: "shell" | "command") {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    setup: { type: "boolean" }, prepare: { type: "boolean" },
    from: { type: "string" }, image: { type: "string" }, root: { type: "string" }, jobs: { type: "boolean" }, share: { type: "string", multiple: true }, backend: { type: "string" }, on: { type: "string" },
    base: { type: "string" }, placement: { type: "string" }, live: { type: "string" }, git: { type: "string", multiple: true }, fleet: { type: "boolean" },
    span: { type: "boolean" }, provider: { type: "string", multiple: true },
    requires: { type: "string", multiple: true }, "allow-dispatch": { type: "boolean" },
    forward: { type: "string", multiple: true }, "allow-cuda": { type: "string" }, "cuda-image": { type: "string" },
    "from-task": { type: "string", multiple: true }, pin: { type: "string", multiple: true },
    cpus: { type: "string" }, "memory-mib": { type: "string" }, "idle-timeout": { type: "string" }, network: { type: "string" },
  } });
  if (dev && !positionals.length) {
    const root = await projectDirectory(".");
    const slug = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 34);
    positionals.push(`dev-${slug}-${createHash("sha256").update(root).digest("hex").slice(0, 9)}`);
  }
  count(positionals, 1);
  if (!dev && (values.setup || values.prepare)) throw new UsageError("--setup and --prepare require fabric dev.");
  if (values.setup && (dev === "command" || values.prepare)) throw new UsageError("--setup cannot run a command or --prepare.");
  if (dev && (values.root !== undefined || values.jobs || values.share)) throw new UsageError("--root, --jobs and --share require fabric env create.");
  const automatic = values.forward?.filter(item => item === "auto").length ?? 0;
  if (automatic > 1) throw new UsageError("Use --forward auto only once.");
  const forwards = values.forward?.filter(item => item !== "auto").map(parseForward);
  const cuda = values["allow-cuda"] !== undefined || values["cuda-image"] !== undefined
    ? { workspace: values["allow-cuda"], image: values["cuda-image"] } : undefined;
  let task;
  if (values["from-task"] || values.pin) {
    if (values["from-task"]?.length !== 1 || values.pin?.length !== 1) {
      throw new UsageError("Use --from-task NAME with one explicit --pin PUBLISHER@DIGEST.");
    }
    task = parseTaskSource({ name: values["from-task"][0], pin: values.pin[0] });
    for (const key of ["image", "root", "jobs", "share", "backend", "on", "placement", "fleet", "span", "provider", "requires", "cpus", "memory-mib",
      "network", "allow-dispatch", "allow-cuda", "cuda-image", "setup", "prepare"] as const) {
      if (values[key] !== undefined) throw new UsageError(`--from-task cannot be combined with --${key}.`);
    }
  }
  if (values.span && values.fleet) throw new UsageError("Choose --fleet or --span.");
  if ([values.live, values.git, values.from].filter(v => v !== undefined).length > 1 ||
      values.live === "" || values.from === "" || values.git?.includes("")) {
    throw new UsageError("Choose one workspace source: --live DIR, --git DIR (repeatable) or --from DIR.");
  }
  for (const flag of ["cpus", "memory-mib"] as const) {
    const value = values[flag];
    if (value !== undefined && !/^\d+$/.test(value)) throw new UsageError(`--${flag} needs a whole number.`);
  }
  const idleTimeoutMs = values["idle-timeout"] === undefined ? undefined : duration("idle-timeout", values["idle-timeout"]);
  const from = values.from === undefined ? undefined : await projectDirectory(values.from).catch(error => {
    if (error instanceof UsageError || error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw new UsageError("--from needs an existing project directory separate from your home and Fabric state. Omit --from for an empty workspace.");
    }
    throw error;
  });
  if (values.base !== undefined && !values.git) throw new UsageError("--base requires --git on creation.");
  const git = values.git && await Promise.all(values.git.map(root => projectDirectory(root)));
  const path = entryPath(directory, positionals[0]!);
  if (dev && (values.from !== undefined || git || values.live !== undefined)) {
    throw new UsageError("fabric dev opens the current directory. Use fabric env create for other sources.");
  }
  const live = dev ? "." : values.live;
  const previous = dev && await present(path) ? await readRecord(path) : undefined;
  const project = live ? await projectDirectory(live) : git?.length === 1 ? git[0] : from;
  const worktree = dev && project ? await worktreeIdentity(project, signal) : undefined;
  if (previous && worktree !== previous.worktree) {
    throw new UsageError(`Environment ${previous.name} belongs to another worktree or revision. Choose a new name. Its files are still available via fabric env path ${previous.name}.`);
  }
  if (previous && !worktree && (previous.source?.kind !== "live" || await workspaceDirectory(path) !== project)) {
    throw new UsageError(`Environment ${previous.name} belongs to another workspace. Choose a different name.`);
  }
  const source = worktree ? { kind: "git", roots: ["."] } : git ? { kind: "git", roots: git.length === 1 ? ["."] : git.map(root => basename(root)), base: values.base } :
    live ? previous?.source ?? await liveSource(directory, live) : undefined;
  const resolved = task && !previous ? await environmentTask(task.name, task.pin, signal) : undefined;
  if (resolved?.files === "project" && !source && !from) throw new UsageError("This task needs a project. Use --live, --git or --from.");
  const workspace = previous ? await workspaceDirectory(path) : project;
  const profile = workspace && !task && !previous?.task && (!previous || values.placement !== undefined || values.prepare)
    ? await projectConfig(workspace) : undefined;
  let placement = values.span ? "span" : values.fleet ? "fleet" : undefined;
  let provider = values.on, members = values.provider, requires = values.requires;
  if (values.placement !== undefined) {
    if (values.placement !== "project" || placement || provider !== undefined || members || requires) {
      throw new UsageError("Use --placement project alone or choose providers explicitly.");
    }
    const where = profile?.placement;
    if (!where) throw new UsageError("--placement project needs a single project with placement in fabric.ts.");
    if (where === "fleet" || where === "auto") placement = "fleet";
    else if ("on" in where) provider = where.on;
    else if ("requires" in where) requires = where.requires;
    else { placement = "span"; members = [...where.span]; }
  }
  const image = values.image ?? previous?.image ?? profile?.image;
  const plan = dev && profile && workspace ? await developmentProfile(workspace, { ...profile, ...(image && { image }) }) : undefined;
  if (values.prepare && !plan?.prepare) {
    throw new UsageError("No unambiguous --prepare command. Choose a single lockfile or set prepare in fabric.ts.");
  }
  const infer = !previous && values.backend !== "wasm" && !requires?.some(term => term.split(",").includes("wasm"));
  const shares = values.share && await Promise.all(values.share.map(path => projectDirectory(path)));
  const config = parseConfig({
    ...(values.root !== undefined && { root: resolve(values.root) }), ...(values.jobs && { jobs: true }), ...(shares && { shares }),
    placement, members, requires, source, provider, worktree, backend: values.backend,
    image: image ?? (infer ? plan?.image : undefined),
    pythonPath: !previous && (plan?.tool === "python3" || plan?.tool === "python") || undefined,
    cpus: values.cpus === undefined ? profile?.cpus : Number(values.cpus),
    memoryMiB: values["memory-mib"] === undefined ? profile?.memoryMiB : Number(values["memory-mib"]),
    idleTimeoutMs, dispatch: values["allow-dispatch"], cuda, forwards: forwards?.length ? forwards : undefined, autoForward: automatic ? true : undefined, cache: profile?.cache,
    ...(values.network !== undefined && { network: values.network }), task, ...resolved,
  });
  if (previous) {
    for (const [key, value] of Object.entries(config)) {
      if (JSON.stringify(Reflect.get(previous, key)) !== JSON.stringify(value)) {
        throw new UsageError(`Environment ${previous.name} already has a different ${key}. Check fabric env list or reopen it without options.`);
      }
    }
  }
  const record = previous ?? await createEntry(path, "environment", config, signal, worktree ? [project!] : git ?? from);
  return { record, setup: values.setup, prepare: values.prepare ? plan?.prepare : undefined };
}

export async function developmentCommand(args: string[], signal: AbortSignal) {
  const boundary = args.indexOf("--");
  const command = boundary < 0 ? [] : args.slice(boundary + 1);
  if (boundary >= 0 && !command[0]) throw new UsageError("Pass a command after -- or omit -- for a shell.");
  const directory = await registry(fabricHome());
  let development;
  {
    using catalog = await catalogLock(directory, signal);
    await reclaimStaging(directory);
    development = await createEnvironment(boundary < 0 ? args : args.slice(0, boundary), directory, signal, command.length ? "command" : "shell");
  }
  const { record, setup, prepare } = development;
  const workspace = await workspaceDirectory(entryPath(directory, record.name));
  if (setup) {
    console.log(workspace);
    return 0;
  }
  const access = record.worktree ? "uses a private Git import at" : "shares read-write, including hidden files, at";
  process.stderr.write(`fabric: ${record.name} ${access} ${workspace}. Run fabric env stop ${record.name} to release capacity.\n`);
  if (prepare) {
    const code = await environmentCommand(["exec", record.name, "--", ...prepare], signal, record.id);
    if (code !== 0) return code;
  }
  return environmentCommand(command.length ? ["exec", record.name, "--", ...command] : ["shell", record.name], signal, record.id);
}

async function manage(action: string, args: string[], directory: string, signal: AbortSignal) {
  if (action === "list") {
    const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
    const rows = await Promise.all((await entries(directory)).map(async record => {
      const folder = entryPath(directory, record.name);
      const state = record.kind === "snapshot" ? "snapshot" : active(folder) ? "running" :
        await interruptedSession(folder, record) ? "interrupted" : "stopped";
      const runningOn = state === "running" ? await runningProviders(folder, record) : undefined;
      return { ...record, state, runningOn };
    }));
    if (values.json) console.log(JSON.stringify(rows));
    else for (const row of rows) console.log(row.name, row.state, row.runningOn?.join(", ") ?? row.provider ?? row.placement ?? "local provider", row.image ?? row.root ?? "stock guest",
      row.source?.kind === "live" ? `live ${row.source.directory}` : row.source?.kind === "git" ? "private Git" : "private");
    return;
  }
  if (action === "create") {
    await createEnvironment(args, directory, signal);
    return;
  }
  const pair = ["snapshot", "fork", "read", "write"].includes(action);
  count(args, pair ? 2 : 1);
  const snapshot = action === "fork" || action === "remove-snapshot";
  const path = entryPath(directory, args[0]!, snapshot ? "snapshot" : "environment");
  const record = await readRecord(path);
  using changing = ["snapshot", "remove"].includes(action)
    ? requireLock(join(path, "operation.sqlite"), `An operation is in progress for ${record.name}.`) : undefined;
  switch (action) {
    case "path":
      console.log(await workspaceDirectory(path));
      return;
    case "start":
    case "resume":
      if (record.jobs) await holdStopped(path, false);
      return startSession(path, record, signal);
    case "stop":
      if (record.jobs) await holdStopped(path, true);
      return stopSession(fabricHome(), path, record, signal);
    case "snapshot":
    case "fork":
    case "remove":
    case "remove-snapshot":
    case "read":
    case "write": {
      if (!snapshot && active(path)) throw new UsageError(`Stop ${record.name} first with fabric env stop ${record.name}.`);
      if (!snapshot && await interruptedSession(path, record)) throw new Error(`Run fabric env stop ${record.name} to withdraw its earlier workspace export.`);
      if (action === "remove" || action === "remove-snapshot") return removeEntry(path, record);
      if (record.source?.kind === "live" && action === "snapshot") {
        throw new UsageError("A live directory stays on its owner. Use --git for an independent branch.");
      }
      const workspace = await workspaceDirectory(path);
      if (action === "read") {
        const file = await open(await workspaceFile(workspace, args[1]!, false), constants.O_RDONLY | constants.O_NOFOLLOW);
        try { for await (const bytes of file.createReadStream()) await writeOutput(process.stdout, bytes, signal); }
        finally { await file.close(); }
      } else if (action === "write") await writeWorkspaceFile(workspace, record.id, args[1]!, process.stdin, signal);
      else {
        const kind = action === "fork" ? "environment" : "snapshot";
        const { forwards, autoForward, worktree, cuda, ...portable } = record;
        await createEntry(entryPath(directory, args[1]!, kind), kind, portable, signal, workspace);
      }
      return;
    }
    default: throw new UsageError(environmentUsage);
  }
}

export async function environmentCommand(args: string[], signal: AbortSignal, expectedId?: string): Promise<number> {
  const [action, ...rest] = args;
  if (!action || action === "--help") { console.log(environmentUsage); return 0; }
  if (!["_serve", "create", "list", "exec", "shell", "check", "path", "start", "resume", "stop", "read", "write", "snapshot", "fork", "remove", "remove-snapshot"].includes(action)) {
    throw new UsageError(`Unknown environment command ${action}.\n${environmentUsage}`);
  }
  if (!rest.length && action !== "list") throw new UsageError(environmentUsage);
  const directory = await registry(fabricHome());
  if (action === "check") return (await import("./environment-check.ts")).checkEnvironment(directory, rest, signal);
  if (action === "_serve") {
    count(rest, 2);
    return worker(entryPath(directory, rest[0]!), rest[1]!, signal);
  }
  if (action !== "exec" && action !== "shell") {
    const perEnvironment = ["start", "resume", "stop", "read", "write"].includes(action);
    using held = perEnvironment ? await operationLock(directory, entryPath(directory, rest[0] ?? ""), signal) : await catalogLock(directory, signal);
    if (!perEnvironment && action !== "list") await reclaimStaging(directory);
    await manage(action, rest, directory, signal);
    return 0;
  }
  let command: string[], stdin: boolean, reportFd = 2, recordFd: number | undefined, ticket: string | undefined;
  const name = rest[0] ?? "";
  const path = entryPath(directory, name);
  if (action === "shell") {
    count(rest, 1);
    stdin = true;
    command = ["/bin/sh"];
  } else {
    const at = rest.indexOf("--");
    const opts = at >= 0 ? rest.slice(1, at) : [];
    if (at < 1 || !rest[at + 1]) throw new UsageError(environmentUsage);
    const { values } = parseArgs({ args: opts, options: {
      stdin: { type: "boolean" }, "report-fd": { type: "string" }, "record-fd": { type: "string" }, "actor-dispatch": { type: "string" },
    } });
    reportFd = reportDescriptor(values["report-fd"]) ?? 2;
    recordFd = recordDescriptor(values["record-fd"], reportFd);
    ticket = values["actor-dispatch"];
    command = rest.slice(at + 1);
    stdin = !!values.stdin;
  }
  async function notDispatched(error: unknown): Promise<never> {
    if (ticket !== undefined) await refuseActorDispatch(fabricHome(), ticket);
    throw error;
  }
  if (ticket !== undefined) await claimActorDispatch(fabricHome(), ticket);
  const record = await readRecord(path).catch(notDispatched);
  if (expectedId && record.id !== expectedId) throw new Error("This environment has been replaced.");
  const workload = createHash("sha256").update(JSON.stringify([record.id, command])).digest("hex");
  const interactive = action === "shell" && process.stdin.isTTY && process.stdout.isTTY;
  using store = await history().catch(notDispatched);
  return await store.track({
    mode: record.placement === "span" ? "span" : "environment",
    ...(interactive && { terminal: name }),
    program: basename(command[0]!), placement: record.provider ?? record.placement ?? "local provider", workload, network: record.network ?? "isolated",
    reason: `The command runs in named environment ${name} on its selected provider.`,
    requested: { ...(record.cpus && { cpus: record.cpus }), ...(record.memoryMiB && { memoryMiB: record.memoryMiB }) },
  }, signal, async job => {
    writeSync(reportFd, `fabric: job ${job.id} · environment ${name}\n`);
    try {
      using held = await operationLock(directory, path, job.signal);
      if ((await readRecord(path)).id !== record.id) throw new Error("This environment has been replaced.");
      await startSession(path, record, job.signal);
    } catch (error) { return notDispatched(error); }
    using terminal = interactive
      ? shellTerminal(process.stdin, process.stdout, process.env.TERM || "xterm") : undefined;
    try {
      const verified = record.source?.kind === "git" && action === "exec"
        ? (await import("./environment-check.ts")).workspaceCommand(record, [command[0]!, ...command.slice(1)]) : command;
      const requestSignal = terminal ? AbortSignal.any([job.signal, terminal.signal]) : job.signal;
      return await requestEnvironment(path, record.id, terminal ? "shell" : "exec", requestSignal, terminal?.argv ?? verified,
        terminal?.bytes ?? (stdin ? process.stdin : undefined), process.stdout, process.stderr, job);
    } catch (error) {
      if (error instanceof EnvironmentRefused) return notDispatched(error);
      if (!(error instanceof EnvironmentOutcomeUnknown)) throw error;
      job.update({ state: "unknown", problem: error.message });
      writeSync(reportFd, `fabric: ${error.message}\n`);
      return 1;
    }
  }, recordFd);
}
