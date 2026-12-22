import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

// Serve Fabric's route and mac-helper CI jobs from a trusted Apple silicon Mac, each in its own single-use sandboxed runner.
//   node scripts/fleet-ci/mac-runner.mjs install   try these files, then copy them with the runner and start the LaunchAgent
//   node scripts/fleet-ci/mac-runner.mjs check     try these files beside the installed service, which keeps running
//   node scripts/fleet-ci/mac-runner.mjs serve     what the LaunchAgent runs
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
const home = join(homedir(), ".local/share/fabric-ci-mac");
const template = join(home, "runner");
// Outside the home directory, which the sandbox closes to the job.
const jobs = "/Users/Shared/fabric-ci-mac";
const concurrentJobs = 3;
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
      try { await serveJob(up => reported(slot, up)); }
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

async function install() {
  // Try the new files first. Until they work, the installed service keeps serving with its own.
  const next = join(home, "next");
  await rm(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true, mode: 0o700 });
  await buildTemplate(next);
  await check(next);
  const domain = `gui/${process.getuid()}`;
  try { execFileSync("launchctl", ["bootout", `${domain}/${service}`], { stdio: "ignore" }); } catch { /* Not installed yet. */ }
  rmSync(template, { recursive: true, force: true });
  renameSync(next, template);
  for (const file of files) copyFileSync(join(import.meta.dirname, file), join(home, file));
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
    ACTIONS_RUNNER_INPUT_JITCONFIG: jitConfig, FABRIC_CI_NODE: process.execPath,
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

async function serveJob(advertise, stop) {
  const name = `${label}-${randomUUID().slice(0, 8)}`;
  // A directory of its own, never reused, so nothing a job leaves running can reach a later one.
  const root = join(jobs, name);
  try { await runJob(name, root, advertise, stop); }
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

/** Register a single-use runner for `runnerLabel` and start it in the sandbox. The files come from beside this one. */
async function startRunner(name, root, { source = template, runnerLabel = label, output = "inherit" } = {}) {
  mkdirSync(jobs, { recursive: true, mode: 0o700 });
  // Clones on APFS. In a child process, because the other slots share this one.
  await run("cp", ["-Rc", source, root]);
  prepareJob(root);
  const { runner, encoded_jit_config: jitConfig } = await github("actions/runners/generate-jitconfig", "-X", "POST",
    "-f", `name=${name}`, "-F", "runner_group_id=1", "-f", `labels[]=${runnerLabel}`, "-f", "work_folder=_work");
  const child = spawn("sandbox-exec", ["-D", `HOME=${homedir()}`, "-D", `JOBS=${jobs}`, "-D", `ROOT=${root}`, "-f", join(import.meta.dirname, "mac-runner.sb"), "./run.sh"],
    { cwd: root, env: jobEnvironment(root, jitConfig), stdio: ["ignore", output, output], detached: true });
  return { runner, child };
}

/** Resolves once a runner says it listens for jobs. A build can pass in a sandbox that keeps the runner itself offline. */
export async function untilListening(child, milliseconds) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let output = "";
  const fail = why => reject(new Error(`The Mac runner ${why} before it listened for jobs.\n${output.slice(-2000)}`));
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", bytes => { if ((output += bytes).includes("Listening for Jobs")) resolve(); });
  }
  child.once("error", error => fail(`failed to start (${error.message})`));
  child.once("close", () => fail("exited"));
  const timer = globalThis.setTimeout(() => fail(`waited ${milliseconds / 1000} s`), milliseconds);
  try { await promise; } finally { clearTimeout(timer); }
}

/** Start one runner from these files under a label no workflow asks for, and require it to listen. */
async function check(source = template) {
  const name = `${label}-check-${randomUUID().slice(0, 8)}`;
  const root = join(jobs, name);
  try {
    const { runner, child } = await startRunner(name, root, { source, runnerLabel: `${label}-check`, output: "pipe" });
    try { await untilListening(child, 60_000); }
    finally {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already gone. */ }
      await github(`actions/runners/${runner.id}`, "-X", "DELETE").catch(() => {});
    }
  } finally { await removeJob(root); }
  console.log("A runner with these files listens for jobs.");
}

async function runJob(name, root, advertise, stop) {
  const { runner, child } = await startRunner(name, root);
  console.log(new Date().toISOString(), "registered", runner.name);
  const signalJob = signal => { try { process.kill(-child.pid, signal); } catch { /* Already gone. */ } };
  const cancel = () => signalJob("SIGINT");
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
    signalJob("SIGKILL");
    await watch;
    // GitHub removes a used runner itself.
    await github(`actions/runners/${runner.id}`, "-X", "DELETE").catch(() => {});
  }
}

async function serve() {
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => stop.abort());
  // A killed service leaves its jobs' directories behind.
  await removeJob(jobs);
  mkdirSync(jobs, { mode: 0o700 });
  await serveSlots(concurrentJobs, advertise => serveJob(advertise, stop.signal), advertiser(setVariable), stop.signal);
}

if (import.meta.main) {
  const command = { install, check, serve }[process.argv[2]];
  if (!command) throw new Error("Usage: mac-runner.mjs install|check|serve");
  await command();
}
