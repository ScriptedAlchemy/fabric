import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

// Serve Fabric's route and mac-helper CI jobs from trusted Apple silicon Macs, each in its own single-use sandboxed runner.
// One Mac runs the service and holds the GitHub login. It can also run jobs on other Macs over SSH, which get only
// single-use registrations.
//   node scripts/fleet-ci/mac-runner.mjs install [LOCAL [HOST=COUNT ...]]
//                                                  try these files, then copy them with the runner and start the LaunchAgent
//   node scripts/fleet-ci/mac-runner.mjs check     try these files beside the installed service, which keeps running
//   node scripts/fleet-ci/mac-runner.mjs serve     what the LaunchAgent runs
//   node mac-runner.mjs job NAME                   what the service runs on another Mac, with the registration on stdin
const repository = "ScriptedAlchemy/fabric";
const label = "fabric-macos-arm64";
const service = "com.fabric.ci-mac";
const runnerVersion = "2.339.1";
const runnerDigest = "7858ee3f0b31047857e4d2a5ab1858ac57dc585152033cc3c806434376826962";
/** What setup-node and setup-go would otherwise download for every job. Each is unpacked into the runner's tool cache. */
export const tools = [
  { name: "node", version: "26.15.1", url: "https://nodejs.org/dist/v26.15.1/node-v26.15.1-darwin-arm64.tar.gz",
    sha256: "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515" },
  { name: "go", version: "1.27.5", url: "https://go.dev/dl/go1.27.5.darwin-arm64.tar.gz",
    sha256: "fc3e42ad253316ca380b8c79650e5949a2070035240bcba14020400eef19d2b0" },
];
const relativeHome = ".local/share/fabric-ci-mac";
const home = join(homedir(), relativeHome);
const runnerNode = `_work/_tool/node/${tools.find(({ name }) => name === "node").version}/arm64/bin/node`;
const template = join(home, "runner");
// Outside the home directory, which the sandbox closes to the job.
const jobs = "/Users/Shared/fabric-ci-mac";
/** How many jobs run at once here and on each other Mac. `install` replaces it when it is given counts. */
const slotsFile = join(home, "slots.json");
const beatMs = 15_000;
// How long launchd lets a stopping service end its jobs.
const exitSeconds = 30;
const files = ["mac-runner.mjs", "mac-runner.sb", "mac-job-started.sh", "hook.mjs"];
const run = promisify(execFile);

async function github(path, ...args) {
  const { stdout } = await run("gh", ["api", `repos/${repository}/${path}`, ...args], { timeout: 30_000 });
  return stdout ? JSON.parse(stdout) : undefined;
}

async function setVariable(online) {
  const variable = (...args) => run("gh", ["variable", ...args, "--repo", repository], { timeout: 15_000 });
  if (online) await variable("set", "FABRIC_MAC_RUNNER", "--body", label);
  else if (await github("actions/variables?per_page=100").then(list => list.variables.some(entry => entry.name === "FABRIC_MAC_RUNNER"))) {
    await variable("delete", "FABRIC_MAC_RUNNER");
  }
}

/** Same-repository PRs use this Mac while the repository variable names its label. It does while any slot is online. */
export function advertiser(set) {
  const online = new Set();
  let advertised;
  let last = Promise.resolve();
  return (slot, up) => {
    if (up) online.add(slot);
    else online.delete(slot);
    // One update at a time, each from the slots online when it runs, so a slow one cannot undo a newer one.
    return last = last.catch(() => {}).then(async () => {
      const next = online.size > 0;
      if (advertised === next) return;
      advertised = undefined;
      await set(next);
      advertised = next;
    });
  };
}

/** Serve one job after another in every slot until `stop`. A failure in one slot leaves the others running. */
export async function serveSlots(count, serveJob, advertise, stop, pauseMs = 5_000) {
  const reported = (slot, up) => advertise(slot, up).catch(error => console.error("advertise:", error.message));
  await Promise.all(Array.from({ length: count }, async (_, slot) => {
    while (!stop.aborted) {
      try { await serveJob(up => reported(slot, up), slot); }
      catch (error) {
        console.error(new Date().toISOString(), error.message);
        await reported(slot, false);
      }
      await setTimeout(pauseMs, undefined, { signal: stop }).catch(() => {});
    }
    await reported(slot, false);
  }));
}

async function fetchPinned(url, sha256) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("the archive does not match its pinned digest");
      return bytes;
    } catch (error) {
      if (attempt === 5) throw new Error(`${url}: ${error.message}`, { cause: error });
      await setTimeout(1000 * 2 ** attempt);
    }
  }
}

const unpack = (bytes, directory, ...options) => {
  mkdirSync(directory, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", directory, ...options], { input: bytes });
};

/** Give a runner the tools and Go modules its jobs need. Each job then gets a copy, and no job can write the original. */
async function fillDownloads(runner, fetchArchive) {
  const cached = ({ name, version }) => join(runner, "_work/_tool", name, version, "arm64");
  for (const tool of tools) {
    unpack(await fetchArchive(tool.url, tool.sha256), cached(tool), "--strip-components=1");
    writeFileSync(`${cached(tool)}.complete`, "");
  }
  const scratch = mkdtempSync(join(tmpdir(), "fabric-ci-go-"));
  try {
    // Loaded here because the installed service has only the files it runs.
    const { downloadGoModules } = await import("../go-download.mjs");
    await downloadGoModules(["native/vz/network", "native/vm-image/agent", "native/bazel"].map(path => join(import.meta.dirname, "../..", path)),
      { go: join(cached(tools.find(({ name }) => name === "go")), "bin/go"), env: { GOMODCACHE: scratch, GOTOOLCHAIN: "local" } });
    // Only the archives. Without its .ziphash file, Go hashes an archive again and checks it against go.sum in the job.
    cpSync(join(scratch, "cache/download"), join(runner, "home/go/pkg/mod/cache/download"), { recursive: true, filter: path => !path.endsWith(".ziphash") });
  } finally { await removeJob(scratch); }
}

/** Unpack the pinned Actions runner, with the downloads its jobs need, into `directory`. */
export async function buildTemplate(directory, fetchArchive = fetchPinned) {
  unpack(await fetchArchive(`https://github.com/actions/runner/releases/download/v${runnerVersion}/actions-runner-osx-arm64-${runnerVersion}.tar.gz`, runnerDigest), directory);
  await fillDownloads(directory, fetchArchive);
}

/** launchd refuses a service whose old instance is still retiring, which takes up to `exitSeconds` while its jobs stop. */
export async function startService(start, pause = setTimeout) {
  for (let waited = 0; ; waited++) {
    try { return start(); }
    catch (error) { if (waited === 2 * exitSeconds) throw error; }
    await pause(1_000);
  }
}

/** Read `install`'s counts: jobs here, then HOST=COUNT for each other Mac. */
export function parseSlots([local, ...others]) {
  const count = text => {
    if (!/^\d$/.test(text ?? "")) throw new Error(`Expected a number of jobs from 0 to 9, not ${text}.`);
    return Number(text);
  };
  return { local: count(local), hosts: Object.fromEntries(others.map(text => {
    const [host, jobs] = text.split("=");
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host)) throw new Error(`${host} is not an SSH host name.`);
    return [host, count(jobs)];
  })) };
}

/** The host of each slot. Undefined is this Mac. */
export const slotHosts = ({ local, hosts }) => [...Array(local).fill(undefined), ...Object.entries(hosts).flatMap(([host, count]) => Array(count).fill(host))];

function readSlots() {
  try { return JSON.parse(readFileSync(slotsFile, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return { local: 3, hosts: {} }; }
}

// A Mac that sleeps or leaves the network drops the connection within 45 seconds.
const ssh = (host, command) => ["ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", host, command]];

/** Copy these files and the checked runner to another Mac, try them there, then put them in place. Its running jobs use copies. */
async function installOn(host, source) {
  const next = `${relativeHome}/next`;
  const receive = async (directory, into, ...names) => {
    const tar = spawn("tar", ["-cf", "-", "-C", directory, ...names], { stdio: ["ignore", "pipe", "inherit"] });
    const unpacked = spawn(...ssh(host, `mkdir -p ${into} && tar -xf - -C ${into}`), { stdio: ["pipe", "inherit", "inherit"] });
    const [[sent], [code]] = await Promise.all([once(tar, "close"), once(unpacked, "close"), pipeline(tar.stdout, unpacked.stdin)]);
    if (sent || code) throw new Error(`Copying the runner to ${host} failed.`);
  };
  await run(...ssh(host, `rm -rf ${next} && mkdir -m 700 -p ${relativeHome} ${next}`));
  await receive(source, `${next}/runner`, ".");
  await receive(import.meta.dirname, next, ...files);
  await check(undefined, host, next);
  await run(...ssh(host, `cd ${relativeHome} && rm -rf runner && mv next/runner runner && mv next/* . && rmdir next`));
}

async function install(...counts) {
  const slots = counts.length ? parseSlots(counts) : readSlots();
  // Try the new files first. Until they work, the installed service keeps serving with its own.
  const next = join(home, "next");
  await rm(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true, mode: 0o700 });
  await buildTemplate(next);
  await check(next);
  for (const host of Object.keys(slots.hosts)) await installOn(host, next);
  const domain = `gui/${process.getuid()}`;
  try { execFileSync("launchctl", ["bootout", `${domain}/${service}`], { stdio: "ignore" }); } catch { /* Not installed yet. */ }
  rmSync(template, { recursive: true, force: true });
  renameSync(next, template);
  for (const file of files) copyFileSync(join(import.meta.dirname, file), join(home, file));
  writeFileSync(slotsFile, JSON.stringify(slots));
  const plist = join(homedir(), "Library/LaunchAgents", `${service}.plist`);
  const log = join(homedir(), "Library/Logs/fabric-ci-mac.log");
  writeFileSync(plist, JSON.stringify({
    Label: service, RunAtLoad: true, KeepAlive: true, ThrottleInterval: 30, ExitTimeOut: exitSeconds,
    ProgramArguments: [process.execPath, join(home, "mac-runner.mjs"), "serve"],
    EnvironmentVariables: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" }, StandardOutPath: log, StandardErrorPath: log,
  }));
  execFileSync("plutil", ["-convert", "xml1", plist]);
  await startService(() => execFileSync("launchctl", ["bootstrap", domain, plist], { stdio: "pipe" }));
  console.log(`Started ${service}. Log: ${log}`);
}

/** The job's whole environment. Nothing from the service's own environment passes through. */
function jobEnvironment(root, jitConfig) {
  const xcode = (...args) => execFileSync(args[0], args.slice(1), { encoding: "utf8" }).trim();
  // Name the tools directly. xcrun's shims keep a cache in the owner's temporary directory, which the job cannot write.
  const tools = [dirname(xcode("xcrun", "--find", "clang")), join(xcode("xcode-select", "-p"), "usr/bin"), join(root, "tools")];
  return {
    HOME: join(root, "home"), TMPDIR: join(root, "tmp"), USER: "fabric-ci", LANG: "en_US.UTF-8",
    PATH: [...tools, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"), SDKROOT: xcode("xcrun", "--show-sdk-path"),
    CLANG_MODULE_CACHE_PATH: join(root, "tmp/clang"),
    ACTIONS_RUNNER_INPUT_JITCONFIG: jitConfig, FABRIC_CI_NODE: join(root, runnerNode),
    ACTIONS_RUNNER_HOOK_JOB_STARTED: join(root, "mac-job-started.sh"),
  };
}

/** Remove a job's directory, including the read-only module cache Go leaves in it. */
async function removeJob(root) {
  await run("chflags", ["-R", "nouchg", root]).catch(() => {});
  await run("chmod", ["-R", "u+rwX", root]).catch(() => {});
  // A cancelled job can still be writing files as it exits.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function serveJob(advertise, stop, host) {
  const name = `${label}-${randomUUID().slice(0, 8)}`;
  if (host) return await followJob(name, await startOn(host, name), advertise, stop);
  // A directory of its own, never reused, so nothing a job leaves running can reach a later one.
  const root = join(jobs, name);
  try { await followJob(name, await startRunner(name, root), advertise, stop); }
  finally { await removeJob(root); }
}

/** Add what a job needs to its copy of the template, which already holds part of the job's home. */
export function prepareJob(root) {
  for (const directory of ["home", "tmp", "tools"]) mkdirSync(join(root, directory), { recursive: true });
  // Actions cache keys depend on the compressor, and the hosted runners that fill the cache have zstd.
  symlinkSync("/opt/homebrew/bin/zstd", join(root, "tools/zstd"));
  for (const name of ["mac-job-started.sh", "hook.mjs"]) copyFileSync(join(import.meta.dirname, name), join(root, name));
  writeFileSync(join(root, "policy"), "fabric-mac\n");
}

async function copyTemplate(root, source = template) {
  mkdirSync(jobs, { recursive: true, mode: 0o700 });
  // Clones on APFS. In a child process, because the other slots share this one.
  await run("cp", ["-Rc", source, root]);
  prepareJob(root);
}

/** Register a single-use runner. Its registration is all a job's Mac needs. */
async function register(name, runnerLabel = label) {
  const { runner, encoded_jit_config: jitConfig } = await github("actions/runners/generate-jitconfig", "-X", "POST",
    "-f", `name=${name}`, "-F", "runner_group_id=1", "-f", `labels[]=${runnerLabel}`, "-f", "work_folder=_work");
  return { runner, jitConfig };
}

/** Start a registered runner in the sandbox. The profile comes from beside this file. */
function startSandbox(root, jitConfig, output) {
  const child = spawn("sandbox-exec", ["-D", `HOME=${homedir()}`, "-D", `JOBS=${jobs}`, "-D", `ROOT=${root}`, "-f", join(import.meta.dirname, "mac-runner.sb"), "./run.sh"],
    { cwd: root, env: jobEnvironment(root, jitConfig), stdio: ["ignore", output, output], detached: true });
  const signal = name => { try { process.kill(-child.pid, name); } catch { /* Already gone. */ } };
  return { child, cancel: () => signal("SIGINT"), kill: () => signal("SIGKILL") };
}

async function startRunner(name, root, { source, runnerLabel, output = "inherit" } = {}) {
  await copyTemplate(root, source);
  const { runner, jitConfig } = await register(name, runnerLabel);
  return { runner, ...startSandbox(root, jitConfig, output) };
}

/** Start a runner on another Mac. It is registered only once that Mac has power and a copy of the runner. */
async function startOn(host, name, { directory = relativeHome, runnerLabel } = {}) {
  const child = spawn(...ssh(host, `exec ${directory}/runner/${runnerNode} ${directory}/mac-runner.mjs job ${name}`), { stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => { /* The exit reports it. */ });
  const kill = () => child.kill("SIGKILL");
  try {
    const ready = Promise.withResolvers();
    child.once("error", ready.reject);
    child.once("close", () => ready.reject(new Error(`${host} did not take a job.`)));
    createInterface({ input: child.stdout }).on("line", line => {
      if (line === "ready") ready.resolve();
      else console.log(line);
    });
    await ready.promise;
    const { runner, jitConfig } = await register(name, runnerLabel);
    console.log(new Date().toISOString(), name, "runs on", host);
    child.stdin.write(`${jitConfig}\n`);
    const beat = setInterval(() => child.stdin.write("\n"), beatMs);
    child.once("close", () => clearInterval(beat));
    // An idle runner there stops when its input ends. A busy one finishes its job.
    return { runner, child, cancel: () => child.stdin.end(), kill };
  } catch (error) { kill(); throw error; }
}

/** Why a runner on another Mac should stop. A running job always finishes, and `caffeinate` keeps the Mac awake for it. */
export function retireReason({ busy, silentMs, power }) {
  if (busy) return;
  if (silentMs > 4 * beatMs) return "the service is out of reach";
  if (!/'AC Power'/.test(power)) return "this Mac runs on battery";
}

/** Run one registered job on this Mac for a service on another one. */
async function job(name) {
  if (!name?.startsWith(label)) throw new Error("Usage: mac-runner.mjs job NAME");
  const power = () => run("pmset", ["-g", "batt"]).then(({ stdout }) => stdout, () => "");
  const refusal = retireReason({ busy: false, silentMs: 0, power: await power() });
  if (refusal) throw new Error(`No runner started: ${refusal}.`);
  const root = join(jobs, name);
  // The service can go away while a job still runs.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  try {
    // The runner beside this file, which an install tries before it replaces the last one.
    await copyTemplate(root, join(import.meta.dirname, "runner"));
    // A Mac that lost power leaves job directories behind. A live one's name is in its process's arguments.
    for (const left of await readdir(jobs)) {
      if (left !== name && await run("pgrep", ["-f", left]).then(() => false, ({ code }) => code === 1)) await removeJob(join(jobs, left));
    }
    console.log("ready");
    const input = createInterface({ input: process.stdin });
    let heard = Date.now(), ended = false, busy = false;
    input.on("line", () => { heard = Date.now(); }).on("close", () => { ended = true; });
    const [jitConfig] = await Promise.race([once(input, "line"), once(input, "close")]);
    if (!jitConfig) throw new Error("No registration arrived.");
    const { child, cancel, kill } = startSandbox(root, jitConfig, "pipe");
    const awake = spawn("caffeinate", ["-is", "-w", String(child.pid)], { stdio: "ignore" });
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", line => {
        busy ||= line.includes("Running job:");
        console.log(line);
      });
    }
    const watch = setInterval(async () => {
      const reason = retireReason({ busy, silentMs: ended ? Infinity : Date.now() - heard, power: await power() });
      if (reason) { console.log(`${name} stops: ${reason}.`); cancel(); }
    }, 5_000);
    await once(child, "exit");
    clearInterval(watch);
    kill();
    awake.kill();
  } finally { await removeJob(root); }
  process.exit();
}

/** Resolves once a runner says it listens for jobs. A build can pass in a sandbox that keeps the runner itself offline. */
export async function untilListening(child, milliseconds) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let output = "";
  const fail = why => reject(new Error(`The Mac runner ${why} before it listened for jobs.\n${output.slice(-2000)}`));
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", bytes => { if ((output += bytes).includes("Listening for Jobs")) resolve(); });
  }
  child.once("error", error => fail(`failed to start (${error.message})`));
  child.once("close", () => fail("exited"));
  const timer = globalThis.setTimeout(() => fail(`waited ${milliseconds / 1000} s`), milliseconds);
  try { await promise; } finally { clearTimeout(timer); }
}

/** Start one runner from these files, here or on `host`, under a label no workflow asks for, and require it to listen. */
async function check(source, host, directory) {
  const name = `${label}-check-${randomUUID().slice(0, 8)}`;
  const root = join(jobs, name);
  const runnerLabel = `${label}-check`;
  try {
    const { runner, child, cancel, kill } = await (host ? startOn(host, name, { directory, runnerLabel }) : startRunner(name, root, { source, runnerLabel, output: "pipe" }));
    try { await untilListening(child, 60_000); }
    finally {
      if (host) { cancel(); await Promise.race([once(child, "close"), setTimeout(30_000)]); }
      kill();
      await github(`actions/runners/${runner.id}`, "-X", "DELETE").catch(() => {});
    }
  } finally { if (!host) await removeJob(root); }
  console.log(`A runner with these files listens for jobs${host ? ` on ${host}` : ""}.`);
}

async function followJob(name, { runner, child, cancel, kill }, advertise, stop) {
  console.log(new Date().toISOString(), "registered", runner.name);
  stop.addEventListener("abort", cancel, { once: true });
  if (stop.aborted) cancel();
  const done = new AbortController();
  const exited = once(child, "exit").finally(() => done.abort());
  const watch = (async () => {
    // The listener needs a few seconds to connect.
    for (let wait = 10_000; !done.signal.aborted; wait = 60_000) {
      await setTimeout(wait, undefined, { signal: done.signal }).catch(() => {});
      if (done.signal.aborted) return;
      try { await advertise((await github(`actions/runners/${runner.id}`)).status === "online"); }
      catch (error) { console.error(name, "status:", error.message); }
    }
  })();
  try {
    const [code, signal] = await exited;
    console.log(new Date().toISOString(), runner.name, "ended:", signal ?? code);
  } finally {
    stop.removeEventListener("abort", cancel);
    kill();
    await watch;
    // GitHub removes a used runner itself, and keeps one whose job still runs.
    await github(`actions/runners/${runner.id}`, "-X", "DELETE").catch(() => {});
  }
}

async function serve() {
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => stop.abort());
  // A killed service leaves its jobs' directories behind.
  await removeJob(jobs);
  mkdirSync(jobs, { mode: 0o700 });
  const slots = slotHosts(readSlots());
  await serveSlots(slots.length, (advertise, slot) => serveJob(advertise, stop.signal, slots[slot]), advertiser(setVariable), stop.signal);
}

if (import.meta.main) {
  const [name, ...args] = process.argv.slice(2);
  const command = { install, check: () => check(), serve, job }[name];
  if (!command) throw new Error("Usage: mac-runner.mjs install [LOCAL [HOST=COUNT ...]]|check|serve");
  await command(...args);
}
