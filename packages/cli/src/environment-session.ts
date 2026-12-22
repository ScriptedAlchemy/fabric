import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { decodeJsonText } from "@fabric/contract";
import { errorMessage, field } from "@fabric/contract/wire";
import { privateWrite } from "@fabric/provider/provider-identity";
import { validPublicationId, withdrawExport } from "./share.ts";
import { discoverMembership } from "./enrollment.ts";
import { assertDirectNetworkingConsent } from "./fleet.ts";
import { shellDispatch } from "./environment-dispatch.ts";
import { shellForward } from "./environment-forward.ts";
import { EnvironmentShell } from "./environment-shell.ts";
import { lock, present, readRecord, requireLock, runtimeAddress, workspaceDirectory, workspaceEnv } from "./environment-store.ts";
import { frames, shellDetached } from "./environment-terminal.ts";
import type { EnvironmentRecord } from "./environment-store.ts";
import type { JobContext } from "./jobs.ts";
import { writeOutput } from "./output.ts";
import { projectExport } from "./project.ts";
import { parseSpanScratch, releaseSpanScratch } from "./span-scratch.ts";
import { openSpan } from "./span-open.ts";
import type { OpenSpan } from "./span-open.ts";
import { jobsOriginSize } from "./environment-placement.ts";
import { liveLimits, publishLiveSpan, retireLiveSpan, sharePath } from "./live-span.ts";
import { guestAdmissionMs } from "./usage.ts";
import { namedReadyProvider } from "./provider-names.ts";

const maxCommandBytes = 1024 * 1024;
const maxOutputBytes = 65536;

async function sessionOwner(path: string, record: EnvironmentRecord) {
  const file = join(path, "owner");
  const entry = await present(file);
  if (!entry) return;
  const invalid = () => new Error("Invalid environment session owner.");
  if (!entry.isFile() || entry.uid !== process.getuid?.() || entry.mode & 0o077) throw invalid();
  await using handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const info = await handle.stat({ bigint: true });
  if (!info.isFile() || Number(info.uid) !== process.getuid?.() || info.mode & 0o077n || info.size > 16384n) throw invalid();
  const contents = await handle.readFile("utf8");
  if (contents === record.id) return { info };
  const decoded = decodeJsonText(contents);
  if (!decoded.ok || field(decoded.value, "id") !== record.id) throw invalid();
  const publicationId = field(decoded.value, "publicationId");
  if (publicationId !== undefined && !validPublicationId(publicationId)) throw invalid();
  const raw = field(decoded.value, "scratch");
  const scratch = parseSpanScratch(raw, record.id);
  if (!scratch && (raw !== undefined || !publicationId)) throw invalid();
  const names = field(decoded.value, "providers");
  const providers = Array.isArray(names) && names.every(name => typeof name === "string") ? names : undefined;
  return { info, scratch, publicationId, providers };
}

export async function runningProviders(path: string, record: EnvironmentRecord) {
  const owner = await sessionOwner(path, record).catch(error => {
    if (field(error, "code") !== "ENOENT") throw error;
  });
  return owner?.providers;
}

export async function interruptedSession(path: string, record: EnvironmentRecord) {
  return !!await sessionOwner(path, record);
}

async function clearSocket(path: string) {
  const socket = join(path, "session.sock");
  const stale = await present(socket);
  if (!stale) return;
  if (!stale.isSocket()) throw new Error("The environment's control path is occupied.");
  await unlink(socket);
}

async function withdrawWorkspace(home: string, path: string, record: EnvironmentRecord, withdraw: (publicationId?: string) => Promise<unknown>) {
  try {
    const owner = await sessionOwner(path, record);
    if (!owner) throw new Error("The environment session owner is missing.");
    await withdraw(owner.publicationId);
    if (owner.scratch) await releaseSpanScratch(home, owner.scratch);
    const file = join(path, "owner");
    const current = await lstat(file, { bigint: true });
    if (current.dev !== owner.info.dev || current.ino !== owner.info.ino || current.ctimeNs !== owner.info.ctimeNs) {
      throw new Error("The environment session owner changed during cleanup.");
    }
    await unlink(file);
  } catch (error) {
    throw new Error(`Could not finish session cleanup for ${record.name}. ${errorMessage(error)} Check the provider at ${home} and retry fabric env stop ${record.name}.`, { cause: error });
  }
}

function disconnected(error: unknown) {
  return error instanceof Error && "code" in error &&
    ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE"].includes(String(error.code));
}

export async function stopSession(home: string, path: string, record: EnvironmentRecord, signal: AbortSignal) {
  if (active(path)) {
    try {
      await requestEnvironment(path, record.id, "stop", signal);
      return;
    } catch (error) {
      signal.throwIfAborted();
      // The worker can exit between observing its lease and connecting to the socket.
      if (!disconnected(error)) throw error;
    }
  }
  await recoverSession(home, path, record, "stop");
}

const shareExport = (record: EnvironmentRecord, index: number) => `env-${record.id}-share${index}`;

export async function recoverSession(home: string, path: string, record: EnvironmentRecord, action: "start" | "stop") {
  using lease = requireLock(join(path, "runtime.sqlite"), `The session for ${record.name} is still active. Retry fabric env stop ${record.name}.`);
  const owner = await sessionOwner(path, record);
  if (owner) {
    if (action === "start" && !owner.publicationId) {
      throw new Error(`The previous session was interrupted without a publication ID. Run fabric env stop ${record.name} before restarting.`);
    }
    await withdrawWorkspace(home, path, record, async publicationId => {
      for (const index of (record.shares ?? []).keys()) await withdrawExport(home, shareExport(record, index));
      await withdrawExport(home, "env-" + record.id, publicationId);
    });
  }
  await clearSocket(path);
  return !!owner;
}

/** `onWait` hears once why the start waits for capacity, and on which providers. */
export async function guestSession(home: string, path: string, record: EnvironmentRecord, signal: AbortSignal,
  onWait?: (why: string) => void) {
  signal.throwIfAborted();
  const workspace = await workspaceDirectory(path);
  let cache;
  if (record.cache) {
    const { projectCacheEnv, ensureProjectCache } = await import("./project-cache.ts");
    cache = await projectCacheEnv(workspace, "linux/arm64");
    await ensureProjectCache(workspace);
  }
  const { registry, self } = await discoverMembership(home);
  signal.throwIfAborted();
  // A jobs Span opens with the machines that are there. Its origin has to be.
  const absent = () => record.jobs ? (record.members ?? []).slice(1).filter(name => !registry.list().some(view =>
    view.state === "ready" && (view.capabilities.name === name || view.capabilities.id === name))) : [];
  const missing = absent();
  if (record.members && missing.length < record.members.length - 1) record = { ...record, members: record.members.filter(name => !missing.includes(name)) };
  const resources = new AsyncDisposableStack();
  try {
    let image = record.image;
    let memoryMiB = record.memoryMiB;
    let chosen: readonly import("@fabric/contract").ReadyProviderView[];
    const { placeEnvironmentWhenReady } = await import("./environment-placement.ts");
    let told = false;
    const waiting = { signal, deadlineAt: performance.now() + guestAdmissionMs(image !== undefined || record.root !== undefined),
      onWait: (why: string) => {
        if (told) return;
        told = true;
        onWait?.(why);
      } };
    if (record.placement) {
      const { readLocalRoot } = await import("./root-architecture.ts");
      const placed = record.root === undefined ? record
        : { ...record, architecture: (await readLocalRoot(record.root, waiting.deadlineAt, signal)).architecture };
      let placement = await placeEnvironmentWhenReady(placed, registry, waiting);
      if (image !== undefined) {
        const { inspectContainerImage, prepareImageArchive } = await import("./container-image.ts");
        const inspected = await inspectContainerImage(image, "linux/arm64", signal);
        const archive = resources.use(await prepareImageArchive(inspected, signal, home));
        image = inspected.identity;
        await registry.refresh();
        placement = await placeEnvironmentWhenReady(record, registry, { ...waiting, root: archive.root });
      }
      chosen = placement.providers;
      memoryMiB = placement.memoryMiB;
    } else {
      const target = record.provider ?? self.id;
      const selected = namedReadyProvider(registry.list(), target);
      if (record.network === "direct") {
        assertDirectNetworkingConsent([selected], record.provider ? `environment provider ${record.provider}` : "the local provider");
      }
      const placement = await placeEnvironmentWhenReady(record, registry, { ...waiting,
        select: views => [namedReadyProvider(views, selected.capabilities.id)] });
      chosen = placement.providers;
    }
    signal.throwIfAborted();
    const providers = chosen.map(view => view.capabilities.id);
    const name = "env-" + record.id;
    const owner = join(path, "owner");
    const session = { id: record.id, publicationId: randomUUID(), providers: chosen.map(view => view.capabilities.name) };
    await privateWrite(owner, JSON.stringify(session), true);
    const publication = await projectExport(home, { directory: workspace, providers, name, publicationId: session.publicationId, signal }).catch(error => {
      throw new Error(`Could not publish the workspace for ${record.name}. ${errorMessage(error)} Run fabric env stop ${record.name} before retrying.`, { cause: error });
    });
    resources.defer(() => withdrawWorkspace(home, path, record, () => publication[Symbol.asyncDispose]()));
    signal.throwIfAborted();
    const mounts = [publication.mount];
    for (const [index, directory] of (record.shares ?? []).entries()) {
      mounts.push(resources.use(await projectExport(home, { directory, providers, name: shareExport(record, index), mode: "ro", at: sharePath(index), signal })).mount);
    }
    const retired = Promise.withResolvers<void>();
    const span = resources.use(await openSpan({ home, providers, mounts, signal,
      ...(record.cpus && { cpus: record.cpus }), ...(memoryMiB && { memoryMiB }),
      ...(record.backend && { backend: record.backend }), ...(record.network && { network: record.network }),
      ...(image && { image }), ...(record.root && { root: record.root }), ...(record.jobs && providers.length > 1 && { originSize: jobsOriginSize }),
      ...(record.jobs && { machineStore: true, onDiagnostic: (_provider: unknown, text: string) => {
        // The others finish their jobs. A new Span has every machine that is there again.
        if (text.startsWith("fabric-span: this member was lost")) retired.resolve();
      } }) }, {
      id: record.id, record: scratch => privateWrite(owner, JSON.stringify({ ...session, scratch })),
    }));
    if (record.jobs) {
      // The worker has no output. Say why the guests every later job would have used are gone.
      resources.defer(async () => {
        const { error } = await span.close();
        if (error) await privateWrite(join(path, "last-error"), `${new Date().toISOString()} ${error}\n`);
      });
      resources.defer(await publishLiveSpan(home, path, record, chosen, span, signal));
    }
    return { run: span.run, cache, ended: Promise.race([span.ended(), publication.closed]), retired: retired.promise,
      ...(missing.length && { async returned() { await registry.refresh(); return absent().length < missing.length; } }), provider: session.providers.join(", "), close: () => resources.disposeAsync() };
  } catch (error) { await resources.disposeAsync(); throw error; }
}

type Session = { run: OpenSpan["run"]; cache?: Record<string, string> | undefined; ended?: Promise<void>; retired?: Promise<void>; returned?(): Promise<boolean>; provider?: string; close(): Promise<void> };

export class EnvironmentRefused extends Error {}
/** Nothing answered at the environment's socket, so no command was sent. */
export class EnvironmentUnavailable extends Error {}
export class EnvironmentOutcomeUnknown extends Error {}

function finishCommand(bytes: Buffer, job?: Omit<JobContext, "job">) {
  const decoded = decodeJsonText(bytes.toString());
  const value = decoded.ok && decoded.value;
  if (!value || typeof value !== "object" || !("code" in value) ||
    (value.code !== null && (typeof value.code !== "number" || !Number.isInteger(value.code) || value.code < 0 || value.code > 255)) ||
    !("processes" in value) || !Number.isSafeInteger(value.processes) ||
    !("cpuMs" in value) || (value.cpuMs !== null && typeof value.cpuMs !== "number") ||
    !("maxRssKiB" in value) || (value.maxRssKiB !== null && typeof value.maxRssKiB !== "number")) {
    throw new Error("Invalid environment command result.");
  }
  const error = "error" in value && typeof value.error === "string" ? value.error : undefined;
  if (value.code === null) {
    if (!error) throw new Error("Missing environment command outcome.");
    if ("neverStarted" in value && value.neverStarted === true) {
      job?.update({ state: "refused", receipt: value, problem: error });
      return 1;
    }
    job?.update({ receipt: value });
    throw new EnvironmentOutcomeUnknown(`The environment could not confirm exit (${error}). Check for side effects before retrying.`);
  }
  const resources = "byProvider" in value && Array.isArray(value.byProvider) ? value.byProvider.map(entry => {
    const provider = field(entry, "provider"), processes = field(entry, "processes"), successfulProcesses = field(entry, "successfulProcesses");
    if (typeof provider !== "string" || typeof processes !== "number" || !Number.isSafeInteger(processes) ||
        typeof successfulProcesses !== "number" || !Number.isSafeInteger(successfulProcesses) ||
        successfulProcesses < 0 || successfulProcesses > processes) throw new Error("Invalid environment process counts.");
    return { provider, processes, successfulProcesses };
  }) : undefined;
  job?.update({ receipt: value, ...(resources && { resources }), ...(error && { problem: error }) });
  job?.exited(value.code);
  return value.code;
}

async function readCommand(req: IncomingMessage) {
  const input = req.iterator({ destroyOnReturn: false });
  const chunks: Buffer[] = [];
  let rest: Buffer | undefined, total = 0;
  while (rest === undefined) {
    const result = await input.next();
    if (result.done) throw new Error("Missing environment command.");
    const bytes = Buffer.from(result.value);
    const end = bytes.indexOf(10);
    const part = end < 0 ? bytes : bytes.subarray(0, end);
    total += part.length;
    if (total > maxCommandBytes) throw new Error("Environment command exceeds 1 MiB.");
    chunks.push(part);
    if (end >= 0) rest = bytes.subarray(end + 1);
  }
  const decoded = decodeJsonText(Buffer.concat(chunks).toString(), { maxBytes: maxCommandBytes, maxNodes: maxCommandBytes });
  const argv = decoded.ok && decoded.value;
  if (!Array.isArray(argv) || !argv.length || !argv[0] || !argv.every(arg => typeof arg === "string" && !arg.includes("\0"))) {
    throw new Error("Expected a guest command and arguments.");
  }
  async function* stdin() {
    if (rest?.length) yield rest;
    for await (const bytes of { [Symbol.asyncIterator]: () => input }) yield Buffer.from(bytes);
  }
  return { argv, input, stdin };
}

function commandHeaders(res: ServerResponse, session: Session) {
  res.writeHead(200, { "Content-Type": "application/octet-stream", ...(session.provider && { "x-fabric-provider": encodeURIComponent(session.provider) }) });
  res.flushHeaders();
}

function commandReceipt(result: Awaited<ReturnType<Session["run"]>>, provider?: string) {
  let cpuMs: number | null = null, maxRssKiB: number | null = null;
  const byProvider = new Map<string, { provider: string; processes: number; successfulProcesses: number }>();
  for (const process of result.processes) {
    const { id, name } = process.provider;
    const counts = byProvider.get(id) ?? { provider: name, processes: 0, successfulProcesses: 0 };
    counts.processes++;
    if ("status" in process.exit && process.exit.status === 0) counts.successfulProcesses++;
    byProvider.set(id, counts);
    if (process.userMs !== null && process.systemMs !== null) cpuMs = (cpuMs ?? 0) + process.userMs + process.systemMs;
    if (process.maxRssKiB !== null) maxRssKiB = Math.max(maxRssKiB ?? 0, process.maxRssKiB);
  }
  // A placed process without a confirmed exit ended with its member. The command that waited for it sees a plain kill.
  const lost = result.processes.flatMap(({ exit }) => "error" in exit ? [exit.error] : [])[0];
  return Buffer.from(JSON.stringify({
    code: result.exitCode ?? (result.signal ? 128 + result.signal : null),
    ...(result.neverStarted && { neverStarted: true }),
    ...(result.error && { error: result.error.slice(0, 4096) }),
    ...(lost && { lost: lost.slice(0, 4096) }), processes: result.processes.length, cpuMs, maxRssKiB, provider, byProvider: [...byProvider.values()], signal: result.signal,
  }));
}

async function runRequest(req: IncomingMessage, res: ServerResponse, session: Session, signal: AbortSignal, record: EnvironmentRecord) {
  const { argv, input, stdin: commandInput } = await readCommand(req);
  const stop = new AbortController();
  const disconnect = () => stop.abort(new Error("Environment command disconnected."));
  res.once("close", disconnect);
  if (res.destroyed) disconnect();
  const runSignal = AbortSignal.any([signal, stop.signal]);
  runSignal.throwIfAborted();
  async function* stdin() {
    // An input error would fail the whole Span. A broken request cancels only its command.
    try { yield* commandInput(); } catch { disconnect(); }
  }
  async function frame(kind: number, bytes: Uint8Array) {
    for (const data of frames(kind, bytes)) await writeOutput(res, data, runSignal);
  }
  commandHeaders(res, session);
  try {
    const result = await session.run(argv[0]!, argv.slice(1), { cwd: "/workspace", signal: runSignal, ...(record.jobs && { background: true }), env: workspaceEnv(record, session.cache),
      ...(req.headers["x-fabric-stdin"] === "1" && { stdin: stdin() }), onStdout: b => frame(1, b), onStderr: b => frame(2, b) });
    if (result.error && result.neverStarted) await frame(2, Buffer.from(`fabric: ${result.error}\n`));
    await frame(3, commandReceipt(result, session.provider));
    res.end();
  } finally { await input.return?.(); }
}

async function runShell(shell: EnvironmentShell, session: Session, record: EnvironmentRecord, argv: string[], signal: AbortSignal) {
  const exit = new AbortController();
  const runSignal = AbortSignal.any([signal, exit.signal]);
  const send = (frame: Buffer) => writeOutput(shell.stdin, frame, runSignal);
  let bridge: ReturnType<typeof shellDispatch> | undefined;
  let forward: Awaited<ReturnType<typeof shellForward>> | undefined;
  const stderr = (bytes: Uint8Array) => shell.output(2, bridge ? bridge.stderr(bytes) : bytes);
  let result: Awaited<ReturnType<Session["run"]>>;
  try {
    if (record.forwards?.length || record.autoForward) {
      try {
        forward = await shellForward(record.forwards ?? [], send, runSignal,
          record.autoForward ? (guest, local) => shell.autoForward(guest, local) : undefined);
      } catch (error) {
        runSignal.throwIfAborted();
        const message = errorMessage(error);
        await stderr(Buffer.from(`fabric: ${message}\n`));
        return commandReceipt({ exitCode: null, signal: null, error: message, neverStarted: true, stdout: "", stderr: "",
          truncated: { stdout: false, stderr: false }, processes: [] }, session.provider);
      }
    }
    if (record.dispatch || record.cuda) bridge = shellDispatch(record.name, send, runSignal, record.cuda);
    const terminal = [bridge ? "dev-terminal" : "terminal", ...(record.autoForward ? ["--forward-auto"] : []), ...argv, "/bin/sh", "-i"];
    result = await session.run("/run/fabric-span/agent", terminal, {
      cwd: "/workspace", signal: runSignal, env: workspaceEnv(record, session.cache), stdin: shell.stdin,
      onStdout: bytes => shell.output(1, bytes), onStderr: bytes => stderr(forward ? forward.stderr(bytes) : bytes),
    });
  } finally {
    exit.abort();
    shell.stdin.destroy();
    await forward?.close();
    await bridge?.settled();
  }
  if (forward) await stderr(forward.remainder());
  if (result.error && result.neverStarted) await shell.output(2, Buffer.from(`fabric: ${result.error}\n`));
  return commandReceipt(result, session.provider);
}

export async function serveEnvironment(path: string, identity: string, signal: AbortSignal,
  start: (signal: AbortSignal) => Promise<Session>, ready: () => void) {
  const record = await readRecord(path);
  if (record.id !== identity) throw new Error("This environment has been replaced.");
  using lease = requireLock(join(path, "runtime.sqlite"), "This environment already owns a guest session.");
  await clearSocket(path);
  await using socket = await runtimeAddress(path);
  const stop = new AbortController();
  signal.throwIfAborted();
  const session = await start(signal);
  const ended = Promise.withResolvers<void>();
  let stopping = false;
  let stopResponse: ServerResponse | undefined;
  let activeCommands = 0;
  let shell: EnvironmentShell | undefined;
  let shellRun: Promise<void> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdleTimer = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const beginStop = (response?: ServerResponse) => {
    if (stopping) {
      if (response && !stopResponse) stopResponse = response;
      return;
    }
    stopping = true;
    stopResponse = response;
    clearIdleTimer();
    ended.resolve();
  };
  // A jobs Span ends by itself: before its providers would end it, when a member is lost, or when an update retires it.
  let retiring = false;
  const retire = async () => {
    if (retiring) return;
    retiring = true;
    await retireLiveSpan(path);
    setTimeout(beginStop, liveLimits.finishWithinMs).unref();
    if (!activeCommands) beginStop();
  };
  const armIdleTimer = () => {
    clearIdleTimer();
    if (record.idleTimeoutMs === undefined || stopping || signal.aborted || stop.signal.aborted || activeCommands || shell?.attached) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (activeCommands === 0 && !shell?.attached) beginStop();
    }, record.idleTimeoutMs);
    idleTimer.unref?.();
  };
  const beginCommand = () => {
    activeCommands += 1;
    clearIdleTimer();
  };
  const endCommand = () => {
    activeCommands -= 1;
    if (activeCommands) return;
    if (retiring) beginStop();
    else armIdleTimer();
  };
  const server = createServer(async (req, res) => {
    try {
      if (req.headers["x-fabric-environment"] !== identity) { res.writeHead(403).end(); return; }
      if (req.method === "POST" && req.url === "/stop") {
        if (stopResponse) { res.writeHead(409).end(`Environment ${record.name} is stopping.`); return; }
        beginStop(res);
        return;
      }
      if (stopping || stop.signal.aborted) { res.writeHead(409).end(`Environment ${record.name} is stopping.`); return; }
      if (req.method === "GET" && req.url === "/ready") { res.end("ready"); return; }
      if (req.method === "POST" && req.url === "/shell") {
        const { argv, stdin } = await readCommand(req);
        if (res.destroyed) return;
        if (stopping) { res.writeHead(409).end(`Environment ${record.name} is stopping.`); return; }
        if (shell?.attached) { res.writeHead(409).end(`A client is already attached to the shell for ${record.name}.`); return; }
        if (activeCommands) { res.writeHead(409).end(`An environment command is active in ${record.name}.`); return; }
        const rows = Number(argv[0]), columns = Number(argv[1]);
        if (argv.length !== 3 || !argv[2] || ![rows, columns].every(value => Number.isInteger(value) && value >= 1 && value <= 65535)) {
          throw new Error("Expected terminal rows, columns and TERM.");
        }
        const reattach = shell !== undefined;
        const current = shell ??= new EnvironmentShell();
        clearIdleTimer();
        commandHeaders(res, session);
        current.attach(res, stdin(), stop.signal, reattach ? [rows, columns] : undefined, () => {
          if (shell === current) armIdleTimer();
        });
        if (!reattach) shellRun = runShell(current, session, record, argv, stop.signal).finally(() => {
          shell = undefined;
          if (current.attached) armIdleTimer();
        }).then(receipt => current.finish(receipt)).catch(() => current.fail());
        return;
      }
      if (req.method !== "POST" || req.url !== "/exec") { res.writeHead(409).end(); return; }
      if (shell) { res.writeHead(409).end(`The shell for ${record.name} is active. Exit the shell before running fabric env exec.`); return; }
      beginCommand();
      let commandSettled = false;
      const finishCommand = () => {
        if (commandSettled) return;
        commandSettled = true;
        endCommand();
      };
      res.once("finish", finishCommand);
      res.once("close", finishCommand);
      try {
        await runRequest(req, res, session, stop.signal, record);
      } catch (error) {
        if (res.headersSent) res.destroy();
        else res.writeHead(400).end(errorMessage(error));
      }
    } catch (error) {
      if (res.headersSent) res.destroy();
      else res.writeHead(400).end(errorMessage(error));
    }
  });
  const connections = new Set<Socket>();
  server.on("connection", socket => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  server.requestTimeout = 0;
  // Keep the stop request open so it can learn the cleanup outcome.
  const dropClients = () => { for (const client of connections) if (client !== stopResponse?.socket) client.destroy(); };
  const aborted = () => beginStop();
  signal.addEventListener("abort", aborted, { once: true });
  try {
    server.listen(socket.path);
    await once(server, "listening");
    signal.throwIfAborted();
    ready();
    if (record.jobs) {
      // Another process retires the Span by removing its record.
      const opened = performance.now();
      const watch = setInterval(async () => {
        if (performance.now() - opened >= liveLimits.stopAfterMs || !await present(join(path, "live.json"))) await retire();
      }, 1000);
      const rejoin = session.returned && setInterval(async () => {
        if (await session.returned!().catch(() => false)) await retire();
      }, liveLimits.rejoinAfterMs);
      stop.signal.addEventListener("abort", () => { clearInterval(watch); clearInterval(rejoin); }, { once: true });
      void session.retired?.then(retire);
    }
    armIdleTimer();
    await (session.ended ? Promise.race([ended.promise, session.ended]) : ended.promise);
  } finally {
    signal.removeEventListener("abort", aborted);
    stopping = true;
    clearIdleTimer();
    stop.abort(new Error("Environment stopped."));
    dropClients();
    // During provider loss, a concurrent stop can still join the cleanup and learn its outcome.
    try {
      await session.close().finally(() => shellRun);
    } catch (error) { stopResponse?.writeHead(500).end(errorMessage(error)); throw error; }
    finally {
      const closed = new Promise<void>(accept => server.close(() => accept()));
      dropClients();
      lease[Symbol.dispose]();
      if (stopResponse && !stopResponse.writableEnded) stopResponse.end("stopped");
      await closed;
    }
  }
}

export async function requestEnvironment(path: string, identity: string, action: "ready" | "stop" | "exec" | "shell", signal: AbortSignal,
  argv: readonly string[] = [], input?: NodeJS.ReadableStream, stdout: Writable = process.stdout, stderr: Writable = process.stderr, job?: Omit<JobContext, "job">) {
  const isDetach = () => action === "shell" && signal.reason === shellDetached;
  const detached = () => { job?.update({ state: "detached" }); return 0; };
  if (isDetach()) return detached();
  signal.throwIfAborted();
  const command = action === "exec" || action === "shell" ? Buffer.from(JSON.stringify(argv) + "\n") : undefined;
  if (command && command.length > maxCommandBytes) throw new Error("Environment command exceeds 1 MiB.");
  await using address = await runtimeAddress(path);
  const req = request({ method: action === "ready" ? "GET" : "POST", socketPath: address.path, path: "/" + action, agent: false,
    headers: { "x-fabric-environment": identity, ...(input && { "x-fabric-stdin": "1" }) }, signal });
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    req.once("response", resolve);
    req.on("error", reject);
    // Without a listener, Node drops the connection of an answer 101 and nothing below would ever end.
    req.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("The environment switched protocols"));
    });
  });
  let sent = false, refused = false;
  req.once("socket", socket => socket.once("connect", () => { sent = true; }));
  const inputFailed = (error: Error) => { req.destroy(error); };
  try {
    if (command) req.write(command);
    input?.once("error", inputFailed);
    if (!input || !command) req.end();
    const res = await response;
    if (res.statusCode !== 200 || !command) {
      refused = res.statusCode === 400 || res.statusCode === 403 || res.statusCode === 409;
      const chunks: Buffer[] = [];
      for await (const bytes of res) chunks.push(bytes);
      const message = Buffer.concat(chunks).toString();
      if (res.statusCode !== 200 || message !== (action === "stop" ? "stopped" : "ready")) {
        throw new Error(message || `Environment request failed (HTTP ${res.statusCode}).`);
      }
      return 0;
    }
    // Wait for admission so a stdin write cannot race a refusal and hide it behind EPIPE.
    input?.pipe(req);
    sent = true;
    const provider = res.headers["x-fabric-provider"];
    job?.update({ state: "running", ...(typeof provider === "string" && { placement: decodeURIComponent(provider) }) });
    let pending: Buffer = Buffer.alloc(0);
    let result: Buffer | undefined;
    for await (const bytes of res) {
      pending = pending.length ? Buffer.concat([pending, bytes]) : bytes;
      while (pending.length >= 5) {
        const kind = pending[0];
        const size = pending.readUInt32BE(1);
        if (result || !size || size > maxOutputBytes || ![1, 2, 3].includes(kind!)) throw new Error("Invalid environment output frame.");
        if (pending.length < 5 + size) break;
        const data = pending.subarray(5, 5 + size);
        if (kind === 3) {
          result = data;
        } else {
          job?.output(data);
          await writeOutput(kind === 1 ? stdout : stderr, data, signal);
        }
        pending = pending.subarray(5 + size);
      }
    }
    if (!result || pending.length) throw new Error("Incomplete environment response.");
    return finishCommand(result, job);
  } catch (error) {
    if (isDetach()) return detached();
    signal.throwIfAborted();
    if (error instanceof EnvironmentOutcomeUnknown) throw error;
    if (command && refused) throw new EnvironmentRefused(errorMessage(error), { cause: error });
    if (command && sent) {
      throw new EnvironmentOutcomeUnknown(`The environment could not confirm exit (${errorMessage(error)}). Check for side effects before retrying.`, { cause: error });
    }
    if (action !== "stop" && disconnected(error)) {
      throw new EnvironmentUnavailable("The guest session is unavailable. Check fabric env list and stop any interrupted session before restarting.", { cause: error });
    }
    throw error;
  } finally {
    if (input) { input.off("error", inputFailed); input.unpipe(req); input.pause(); }
    req.destroy();
    await response.catch(() => {});
  }
}

export function active(path: string) {
  using idle = lock(join(path, "runtime.sqlite"));
  return !idle;
}
