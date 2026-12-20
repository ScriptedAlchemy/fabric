// A provider updating itself at a fleet owner's request. The provider stages the release and drains; a helper outside
// the service swaps the installation, restarts the service, verifies the new provider and rolls back on failure.
import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodeJsonText } from "@fabric/contract";
import type { ProviderId } from "@fabric/contract";
import {
  encodeProviderUpdate, parseProviderUpdateRequest, previewVersion, providerUpdateCancellable, providerUpdateTerminal,
} from "@fabric/contract/update";
import type { ProviderUpdatePhase, ProviderUpdateReply, ProviderUpdateState } from "@fabric/contract/update";
import { field } from "@fabric/contract/wire";
import { privateWrite } from "@fabric/provider/provider-identity";
import { savedState } from "@fabric/provider/saved-state";
import { mainModule, version } from "./build-dir.ts";
import { requestControl } from "./control-socket.ts";
import { managedInstall, managedInstallAt } from "./managed-install.ts";
import type { ManagedInstall } from "./managed-install.ts";
import { quietState } from "./quiet.ts";
import { adoptManagedInstall, existingService, managedProgram, restartService, restoreService, serviceLayout } from "./service.ts";
import type { ServiceRecord } from "./service.ts";
import { claimStaging, stagePreview, swapInstall } from "./update.ts";

/** A helper phase that has not moved for this long belongs to a helper that is gone. */
const abandonedMs = 15 * 60_000;
/** How long a restarted provider has to answer with its new version. */
const restartMs = 120_000;
/** The quiet state outlasts the drain deadline by this much, which covers the swap, restart and verification. */
const quietMarginMs = 15 * 60_000;

const stateFile = (home: string) => join(home, savedState.update.file);
const stagingOf = (install: Pick<ManagedInstall, "prefix">) => join(install.prefix, "lib", ".fabric-update");
const stagedOf = (install: Pick<ManagedInstall, "prefix">) => join(stagingOf(install), "prefix", "lib", "fabric-cli");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function readUpdateState(home: string): Promise<ProviderUpdateState | undefined> {
  try { return savedState.update.parse(await readFile(stateFile(home))); }
  catch (error) {
    if (field(error, "code") === "ENOENT") return undefined;
    throw error;
  }
}

async function writeState(home: string, state: ProviderUpdateState, phase: ProviderUpdatePhase, why?: string) {
  const { why: _previous, ...rest } = state;
  const next: ProviderUpdateState = { ...rest, phase, at: Date.now(), ...(why !== undefined && { why }) };
  await privateWrite(stateFile(home), JSON.stringify(next));
  return next;
}

/** The managed installation an update replaces: the one this provider runs, or the one in the default prefix. */
async function updateTarget() {
  const current = await managedInstall(mainModule);
  if (current) return current;
  const prefix = process.env.FABRIC_INSTALL_PREFIX ?? join(homedir(), ".local");
  return managedInstallAt(join(prefix, "bin", "fabric")).catch(error => {
    throw new Error(`No installation made by install.sh to update. ${message(error)} Install one in ${prefix} first.`);
  });
}

/** The installed Fabric service, when it runs this provider's home. */
async function serviceFor(home: string) {
  const record = await existingService(serviceLayout());
  if (!record) throw new Error("This provider does not run as a Fabric service, so it cannot restart itself.");
  if (record.home !== home) throw new Error(`The Fabric service runs FABRIC_HOME ${record.home}, not this provider's ${home}.`);
  return record;
}

/** Removes the quiet state only while it still holds the value this update wrote. */
async function releaseQuiet(home: string, state: ProviderUpdateState) {
  if (!state.quietUntil) return;
  const path = join(home, "quiet-until");
  const current = await readFile(path, "utf8").catch(() => undefined);
  if (current === state.quietUntil) await rm(path, { force: true });
}

async function finish(home: string, state: ProviderUpdateState, phase: ProviderUpdatePhase, why?: string) {
  const install = await managedInstallAt(state.launcher).catch(() => undefined);
  if (install) await rm(stagingOf(install), { recursive: true, force: true });
  await releaseQuiet(home, state);
  return writeState(home, state, phase, why);
}

export interface ProviderUpdateHost {
  readonly home: string;
  readonly self: ProviderId;
  /** The fabric's seed, which owns the fleet. Undefined while the provider is joining. */
  readonly seed: () => ProviderId | undefined;
  /** Why the provider cannot restart now, or undefined when it has no jobs and no busy peer sessions. */
  readonly busy: () => string | undefined;
  readonly signal: AbortSignal;
}

/** Serves update requests on the peer session and owns an update until it hands the swap to its helper. */
export async function providerUpdates(host: ProviderUpdateHost) {
  const { home } = host;
  let running: { id: string; cancel: AbortController } | undefined;
  await reconcile(home);

  async function start(requester: ProviderId, id: string, commit: string, drainMs: number): Promise<ProviderUpdateReply> {
    const existing = await readUpdateState(home);
    if (existing?.id === id) return { state: existing };
    if (existing && !providerUpdateTerminal.has(existing.phase) && Date.now() - existing.at < abandonedMs) {
      return { refused: `Update ${existing.id} to ${existing.commit} is ${existing.phase}.` };
    }
    let install: ManagedInstall, record: ServiceRecord;
    try { [install, record] = await Promise.all([updateTarget(), serviceFor(home)]); }
    catch (error) { return { refused: message(error) }; }
    const to = previewVersion(commit);
    const base = { schema: 1 as const, id, commit, requester, from: version, to, deadline: Date.now() + drainMs, launcher: install.launcher, provider: process.pid };
    const [recorded, managed] = await Promise.all([record.cli, managedProgram(install).cli].map(path => realpath(path).catch(() => path)));
    if (version === to && recorded === managed) {
      return { state: await writeState(home, { ...base, phase: "current", at: 0 }, "current") };
    }
    try { await claimStaging(install); }
    catch (error) { return { refused: message(error) }; }
    const state = await writeState(home, { ...base, phase: "staging", at: 0 }, "staging");
    const cancel = new AbortController();
    running = { id, cancel };
    void run(state, install, AbortSignal.any([cancel.signal, host.signal])).catch(error => {
      process.stderr.write(`fabric: Update ${id} failed. ${message(error)}\n`);
    }).finally(() => { if (running?.id === id) running = undefined; });
    return { state };
  }

  async function run(accepted: ProviderUpdateState, install: ManagedInstall, signal: AbortSignal) {
    let state = accepted;
    const stopped = () => finish(home, state, host.signal.aborted ? "failed" : "cancelled",
      host.signal.aborted ? "The provider stopped before the swap." : `Cancelled by ${state.requester} before the swap.`);
    try {
      await stagePreview(install, stagingOf(install), state.commit, signal, ["ignore", 2, "pipe"]);
    } catch (error) {
      if (signal.aborted) return stopped();
      return finish(home, state, "failed", `The release did not pass its checks. ${message(error)}`);
    }
    if (!quietState(home)) {
      const quietUntil = new Date(Math.max(Date.now(), state.deadline) + quietMarginMs).toISOString();
      await privateWrite(join(home, "quiet-until"), quietUntil);
      state = { ...state, quietUntil };
    }
    state = await writeState(home, state, "draining");
    for (;;) {
      if (signal.aborted) return stopped();
      const busy = host.busy();
      if (!busy) break;
      if (Date.now() >= state.deadline) return finish(home, state, "busy", `Still busy at the drain deadline: ${busy}.`);
      await delay(250, undefined, { signal }).catch(() => {});
    }
    state = await writeState(home, state, "swapping");
    try { await spawnHelper(home, state.id); }
    catch (error) { return finish(home, state, "failed", `Could not start the update helper. ${message(error)}`); }
  }

  async function handle(requester: ProviderId, body: Uint8Array): Promise<ProviderUpdateReply> {
    const request = parseProviderUpdateRequest(body);
    if (!request.ok) return { refused: `Invalid update request at ${request.error.path}. ${request.error.message}` };
    if (requester !== host.self && requester !== host.seed()) {
      return { refused: "Only this provider and its fabric's seed can update it." };
    }
    const { value } = request;
    if (value.kind === "start") return start(requester, value.id, value.commit, value.drainMs);
    const state = await readUpdateState(home);
    if (state?.id !== value.id) return { refused: `No update ${value.id} on this provider.` };
    if (value.kind === "cancel") {
      if (!providerUpdateCancellable.has(state.phase)) {
        return providerUpdateTerminal.has(state.phase) ? { state } : { refused: `Update ${state.id} is ${state.phase} and finishes or rolls back on its own.` };
      }
      running?.cancel.abort();
    }
    return { state };
  }

  return {
    async reply(requester: ProviderId, body: Uint8Array) {
      return { body: encodeProviderUpdate(await handle(requester, body).catch(error => ({ refused: message(error) }))) };
    },
  };
}

/** A provider that stopped while it owned an update leaves it to the next start, which ends it and frees its lock. */
async function reconcile(home: string) {
  const state = await readUpdateState(home).catch(() => undefined);
  if (state && providerUpdateCancellable.has(state.phase)) await finish(home, state, "failed", "The provider stopped before the swap.");
}

/** The helper leaves the service's process group and, on Linux, its cgroup, so the restart it asks for does not stop it. */
async function spawnHelper(home: string, id: string) {
  const argv = [process.execPath, mainModule, "service", "apply-update", "--home", home];
  if (process.platform === "linux") {
    const unit = `fabric-update-${id.slice(0, 8)}`;
    const env = ["PATH", "HOME", "FABRIC_INSTALL_PREFIX"].flatMap(key => process.env[key] === undefined ? [] : [`--setenv=${key}=${process.env[key]}`]);
    await new Promise<void>((resolve, reject) => {
      const child = spawn("systemd-run", ["--user", "--collect", "--quiet", `--unit=${unit}`, ...env, "--", ...argv], { stdio: "ignore" });
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error(`systemd-run exited with ${code}`)));
    });
    return;
  }
  const log = openSync(join(home, "update.log"), "a", 0o600);
  try {
    const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", log, log], env: { ...process.env, FABRIC_HOME: home } });
    child.unref();
  } finally {
    closeSync(log);
  }
}

async function runningProvider(home: string) {
  const response = await requestControl(home, { method: "GET", path: "/version", signal: AbortSignal.timeout(2_000) });
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(Buffer.from(chunk));
  if (response.statusCode !== 200) throw new Error(`The provider answered ${response.statusCode}.`);
  const decoded = decodeJsonText(Buffer.concat(chunks).toString("utf8"));
  const value = decoded.ok ? decoded.value : undefined;
  const running = field(value, "version"), pid = field(value, "pid");
  if (typeof running !== "string" || typeof pid !== "number") throw new Error("The provider sent an invalid version reply.");
  return { version: running, pid };
}

/** Waits for a provider process other than `previous` that serves its enrollment and reports `expected`. */
async function awaitProvider(home: string, expected: string, previous: number) {
  const deadline = Date.now() + restartMs;
  let last = "it did not answer";
  while (Date.now() < deadline) {
    try {
      const running = await runningProvider(home);
      if (running.pid !== previous && running.version === expected) return running.pid;
      last = `it reports ${running.version}${running.pid === previous ? " from the previous process" : ""}`;
    } catch (error) { last = message(error); }
    await delay(500);
  }
  throw new Error(`The provider did not come back with ${expected} within ${restartMs / 1000} s: ${last}.`);
}

/** Boots a guest with the new installation on this host, in the native VM when the installation has one. */
async function smoke(install: ManagedInstall, home: string, id: string, native: boolean) {
  const marker = `fabric-update-${id}`;
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(install.launcher, ["run", "--preset", "local", "--no-project", "--cpus", "1", "--memory-mib", "256", "--timeout", "3m",
      "--", "/bin/sh", "-c", `echo ${marker}`], { env: { ...process.env, FABRIC_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
  if (result.code !== 0 || !result.stdout.includes(marker)) {
    throw new Error(`The guest smoke test failed with ${result.code}. ${result.stderr.trim()}`);
  }
  if (native && /native-vm unavailable/.test(result.stderr)) {
    throw new Error(`The guest smoke test fell back to Wasm. ${result.stderr.trim()}`);
  }
}

/** `fabric service apply-update`: the swap, restart, verification and rollback of a drained provider. */
export async function applyProviderUpdate(home: string) {
  let state = await readUpdateState(home);
  if (state?.phase !== "swapping") throw new Error(`No drained update is waiting in ${home}.`);
  const install = await managedInstallAt(state.launcher);
  const never = new AbortController().signal;
  let nativeWorkedBeforeSwap: boolean;
  try {
    nativeWorkedBeforeSwap = (await (await import("./local.ts")).checkNative()).available;
    await swapInstall(install, stagedOf(install), never);
  } catch (error) { return finish(home, state, "failed", message(error)); }
  let replaced: ServiceRecord | undefined;
  let running = state.provider;
  try {
    replaced = (await adoptManagedInstall(install))?.replaced;
    state = await writeState(home, state, "restarting");
    await restartService();
    state = await writeState(home, state, "verifying");
    running = await awaitProvider(home, state.to, running);
    await smoke(install, home, state.id, nativeWorkedBeforeSwap);
    return await finish(home, state, "updated");
  } catch (error) {
    const why = message(error);
    state = await writeState(home, state, "rolling-back", why);
    try {
      await swapInstall(install, stagedOf(install), never);
      if (replaced) await restoreService(replaced);
      await restartService();
      await awaitProvider(home, state.from, running);
      return await finish(home, state, "rolled-back", why);
    } catch (rollback) {
      return finish(home, state, "failed", `${why} Rolling back also failed: ${message(rollback)}`);
    }
  }
}
