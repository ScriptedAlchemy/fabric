// The Fabric service's own process. It owns the provider's sockets and starts each build of the provider as a child, so
// an update runs the new build beside the old one: the new one takes the sockets and the old one keeps its guests.
// It outlives every update and changes only when the service manager restarts it, so it stays small, and everything it
// runs is loaded at startup.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { cp, link, mkdir, readdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, field } from "@fabric/contract/wire";
import { privateDirectory, privateRead, privateWrite } from "@fabric/provider/provider-identity";
import { bindControl, bindShared } from "./control-socket.ts";
import type { SharedSocket } from "./control-socket.ts";
import { managedInstall } from "./managed-install.ts";
import { contains } from "./project.ts";
import { parseProviderListen, parseProviderOptions } from "./provider-options.ts";
import { standbyMs, supervisedEnv } from "./supervised.ts";
import type { HandoverResult, RetiredBuild, ToBuild, ToService } from "./supervised.ts";

/**
 * A build that has not prepared, listened or retired by then is given up while an older one can keep serving. Preparing
 * can build published tasks. A service's first build has no limit, because giving it up would only start it again.
 */
const prepareMs = 5 * 60_000;
const switchMs = 60_000;
/** How long a build told to stop may take before it is killed. */
const stopMs = 30_000;
const respawnMs = 5_000;

export interface BuildCommand {
  readonly command: "up" | "join";
  readonly args: readonly string[];
  readonly execPath: string;
  readonly cli: string;
  readonly env: NodeJS.ProcessEnv;
}

export async function rememberedPort(path: string): Promise<number | undefined> {
  try {
    const text = (await privateRead(path)).toString("utf8").trim();
    const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;
    return port > 0 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

async function bindProvider(home: string, listen: string) {
  const { host, port } = parseProviderListen(listen);
  const saved = join(home, "port");
  const remembered = port === 0 ? await rememberedPort(saved) : undefined;
  let handle: SharedSocket;
  try { handle = bindShared(host, remembered ?? port); }
  catch (error) {
    if (remembered === undefined || field(error, "code") !== "EADDRINUSE") throw error;
    handle = bindShared(host, 0);
  }
  const bound: { port?: number } = {};
  handle.getsockname!(bound);
  if (port === 0 && bound.port !== remembered) await privateWrite(saved, `${bound.port}\n`);
  return { handle, port: bound.port! };
}

async function linkTree(from: string, to: string) {
  await mkdir(to, { mode: 0o700 });
  await Promise.all((await readdir(from, { withFileTypes: true })).map(async entry => {
    const source = join(from, entry.name), target = join(to, entry.name);
    if (entry.isDirectory()) await linkTree(source, target);
    else if (entry.isSymbolicLink()) await symlink(await readlink(source), target);
    else await link(source, target);
  }));
}

/**
 * An update replaces the files of a managed installation in place, while the build that started from them still runs
 * guests and loads code. So each build runs from its own hard links, which cost no space and outlive the swap.
 */
async function privateFiles(command: BuildCommand, builds: string, name: string) {
  const install = await managedInstall(command.cli);
  if (!install) return { command, directory: undefined };
  // The record can name the installation through a link, or a Node outside it, which runs from where it is.
  const cli = await realpath(command.cli), node = await realpath(command.execPath);
  const directory = join(builds, name);
  try { await linkTree(install.installDir, directory); }
  catch (error) {
    await rm(directory, { recursive: true, force: true });
    if (field(error, "code") !== "EXDEV") throw error;
    await cp(install.installDir, directory, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  }
  const moved = (path: string) => join(directory, relative(install.installDir, path));
  return { directory, command: { ...command, cli: moved(cli), execPath: contains(install.installDir, node) ? moved(node) : command.execPath } };
}

class Build {
  readonly exited: Promise<number>;
  readonly pid: number;
  held: RetiredBuild | undefined;
  readonly #child: ChildProcess;
  #gone = false;
  #stopping = false;

  constructor(child: ChildProcess, onMessage: (message: ToService) => void) {
    this.#child = child;
    this.pid = child.pid ?? 0;
    this.exited = new Promise(resolve => {
      child.once("error", error => { process.stderr.write(`fabric: ${error.message}\n`); if (!child.pid) { this.#gone = true; resolve(1); } });
      child.once("exit", code => { this.#gone = true; resolve(code ?? 1); });
    });
    child.on("message", message => onMessage(message as ToService));
  }

  get gone() { return this.#gone; }
  get stopping() { return this.#stopping; }

  send(message: ToBuild, handle?: SharedSocket) {
    // A build that is exiting is handled by its exit.
    if (this.#child.connected) this.#child.send(message, handle as never, () => {});
  }

  async expect<T extends ToService["type"]>(type: T, ms: number | undefined): Promise<Extract<ToService, { type: T }>> {
    const reply = Promise.withResolvers<Extract<ToService, { type: T }>>();
    const onMessage = (message: unknown) => {
      if ((message as ToService).type === type) reply.resolve(message as Extract<ToService, { type: T }>);
    };
    this.#child.on("message", onMessage);
    const timer = ms === undefined ? undefined : setTimeout(() => reply.reject(new Error(`it was not ${type} within ${ms / 1000} s`)), ms);
    void this.exited.then(code => reply.reject(new Error(`it exited with ${code}`)));
    try { return await reply.promise; }
    finally {
      clearTimeout(timer);
      this.#child.off("message", onMessage);
    }
  }

  kill(signal: NodeJS.Signals) { if (!this.#gone) this.#child.kill(signal); }

  /** SIGTERM cancels the build's jobs and tells their submitters; a build that ignores it is killed. */
  async stop() {
    this.#stopping = true;
    this.kill("SIGTERM");
    const timer = setTimeout(() => this.kill("SIGKILL"), stopMs);
    try { return await this.exited; }
    finally { clearTimeout(timer); }
  }
}

/** Runs a provider until the service manager stops it. `read` returns what the service should run now. */
export async function superviseProvider(home: string, read: () => Promise<BuildCommand>): Promise<number> {
  await privateDirectory(home);
  const first = await read();
  const listen = (command: BuildCommand) => parseProviderOptions(command.command, command.args).values.listen ?? "0.0.0.0:0";
  await using control = await bindControl(home);
  const tcp = await bindProvider(home, listen(first));
  const builds = join(home, "builds");
  // This process holds the home, so what is left here belongs to builds that are gone.
  await rm(builds, { recursive: true, force: true });
  await mkdir(builds, { mode: 0o700 });
  for (const name of await readdir(home)) if (/^old-\d+\.sock$/.test(name)) await rm(join(home, name), { force: true });

  let current: Build | undefined;
  let count = 0, switching = false, recovering = false;
  const retiring = new Set<Build>();
  const running = new Set<Build>();
  const stopping = new AbortController();
  const finished = Promise.withResolvers<number>();
  const log = (text: string) => process.stderr.write(`fabric: ${text}\n`);

  const timers = new Map<Build, NodeJS.Timeout[]>();
  const clearTimers = (build: Build) => {
    for (const timer of timers.get(build) ?? []) clearTimeout(timer);
    timers.delete(build);
  };

  const retired = () => [...retiring].flatMap(build => build.held ?? []);
  const tellCurrent = () => current?.send({ type: "retired-builds", retired: retired() });
  const give = (build: Build) => {
    build.send({ type: "control" }, control.handle);
    build.send({ type: "tcp", port: tcp.port, retired: retired() }, tcp.handle);
  };

  async function start(command: BuildCommand) {
    if (listen(command) !== listen(first)) throw new Error("The recorded --listen changed. Restart the service through its manager to move the provider.");
    const files = await privateFiles(command, builds, String(++count));
    const { execPath, cli, args, env } = files.command;
    const child = spawn(execPath, [cli, command.command, ...args], {
      env: { ...env, [supervisedEnv]: "1" }, stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const build: Build = new Build(child, message => {
      if (message.type === "held") {
        build.held = message.held;
        if (retiring.has(build)) tellCurrent();
      } else if (message.type === "handover") {
        void replace(message.retireMs).then(result => build.send({ type: "handover-result", result }),
          error => build.send({ type: "handover-result", error: errorMessage(error) }));
      }
    });
    running.add(build);
    void build.exited.then(async code => {
      running.delete(build);
      clearTimers(build);
      if (files.directory) await rm(files.directory, { recursive: true, force: true });
      if (retiring.delete(build)) {
        log(`Replaced build ${build.pid} ended.`);
        tellCurrent();
      }
      if (build === current && !switching && !recovering) await currentExited(code);
    }).catch(error => log(errorMessage(error)));
    return build;
  }

  /** Makes a replaced build the provider again. One that does not answer is stopped, because only one build may serve. */
  async function giveBack(build: Build) {
    retiring.delete(build);
    clearTimers(build);
    const serving = build.expect("serving", switchMs);
    give(build);
    try {
      await serving;
      current = build;
      tellCurrent();
      return true;
    } catch (error) {
      log(`Build ${build.pid} did not take the provider back: ${errorMessage(error)}.`);
      await build.stop();
      return false;
    }
  }

  /**
   * The current build ended by itself. The newest replaced build that still runs takes the provider back: its files and
   * state are here, and starting the failed build again could fail forever. With none left, the service ends and its
   * manager restarts it, which would stop the guests of any build that still ran.
   */
  async function currentExited(code: number) {
    recovering = true;
    try { await recover(code); }
    finally { recovering = false; }
  }

  async function recover(code: number) {
    for (;;) {
      current = undefined;
      const older = [...retiring].findLast(build => !build.gone && !build.stopping);
      if (older && !stopping.signal.aborted) {
        log(`The provider exited with ${code}. Build ${older.pid}, which it replaced, serves again.`);
        switching = true;
        try { await giveBack(older); }
        finally { switching = false; }
      } else if (retiring.size && !stopping.signal.aborted) {
        log(`The provider exited with ${code}. Starting it again beside ${retiring.size} replaced build(s).`);
        await delay(respawnMs, undefined, { signal: stopping.signal }).catch(() => {});
        // A failed start leaves no current build, and this loop decides again.
        await replace(0).catch(error => log(errorMessage(error)));
      } else return finished.resolve(code);
      const serving = current as Build | undefined;
      if (serving && !serving.gone) return;
      if (serving) code = await serving.exited;
    }
  }

  async function replace(retireMs: number): Promise<HandoverResult> {
    if (switching) throw new Error("Another build is already starting.");
    if (stopping.signal.aborted) throw new Error("The service is stopping.");
    switching = true;
    let next: Build | undefined;
    const previous = current;
    const limited = previous !== undefined || retiring.size > 0;
    let paused = false;
    try {
      next = await start(await read());
      await next.expect("prepared", limited ? prepareMs : undefined);
      if (previous && !previous.gone) {
        paused = true;
        const held = previous.expect("held", switchMs);
        previous.send({ type: "retire" });
        await held.catch(error => { if (!previous.gone) throw error; });
        if (!previous.gone) retiring.add(previous);
      }
      const serving = next.expect("serving", limited ? switchMs : undefined);
      give(next);
      const { version } = await serving;
      await control.started();
      current = next;
      if (previous && retiring.has(previous)) {
        // Even without work, it stays able to serve again until the new build has lasted a while.
        timers.set(previous, [setTimeout(() => previous.send({ type: "finish" }), standbyMs), setTimeout(() => {
          log(`Replaced build ${previous.pid} still had work after ${retireMs / 60_000} minutes. Stopping it.`);
          void previous.stop();
        }, Math.max(standbyMs, retireMs))]);
        log(`${version} serves as ${next.pid}. The build it replaced, ${previous.pid}, finishes ${previous.held?.jobs ?? 0} job(s).`);
      }
      tellCurrent();
      return { pid: next.pid, version };
    } catch (error) {
      const why = `The new build did not start: ${errorMessage(error)}.`;
      // Only one process may listen and write membership, so the failed build is gone before the previous one resumes.
      next?.kill("SIGKILL");
      await next?.exited;
      if (previous && !previous.gone && (!paused || await giveBack(previous))) log(`${why} Build ${previous.pid} keeps serving.`);
      throw new Error(why, { cause: error });
    } finally {
      switching = false;
      // An exit during the switch was left to this function.
      if (current?.gone && !recovering && !stopping.signal.aborted) void currentExited(await current.exited);
    }
  }

  const stop = () => stopping.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  stopping.signal.addEventListener("abort", () => finished.resolve(0), { once: true });
  try {
    // A stop must not wait for a build that is still preparing.
    void replace(0).catch(error => {
      log(errorMessage(error));
      finished.resolve(1);
    });
    return await finished.promise;
  } finally {
    stopping.abort();
    await Promise.all([...running].map(build => build.stop()));
    tcp.handle.close();
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}
