import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { access, chmod, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { fabricHome } from "@fabric/provider/provider-identity";
import { savedState, unreadableSavedState } from "@fabric/provider/saved-state";
import { installed, mainModule, nodeBuildDir } from "./build-dir.ts";
import { providerFlagOptions } from "./provider-options.ts";
import { serviceUsage, UsageError } from "./usage.ts";

const execute = promisify(execFile);

const actions = ["install", "status", "logs", "uninstall", "run"] as const;
type Action = typeof actions[number];

export type CommandResult = { code: number; stdout: string; stderr: string };
export type CommandRunner = (file: string, args: readonly string[]) => Promise<CommandResult>;

type LinuxLayout = {
  platform: "linux";
  homeDirectory: string;
  uid: number;
  unitPath: string;
  recordPath: string;
  logPath: string;
};

type DarwinLayout = {
  platform: "darwin";
  homeDirectory: string;
  uid: number;
  plistPath: string;
  recordPath: string;
  logPath: string;
};

export type ServiceLayout = LinuxLayout | DarwinLayout;

export type ServiceRecord = {
  schema: 1;
  command: "up" | "join";
  args: string[];
  home: string;
  cwd: string;
  execPath: string;
  cli: string;
  logPath: string;
};

export type ServiceDeps = {
  run?: CommandRunner;
  paths?: ServiceLayout;
  fabricHome?: string;
  execPath?: string;
  cwd?: string;
  /** Names of groups this user has that the running service lacks. */
  missingGroups?: () => Promise<string[]>;
  /** Why the recorded command could not start from this build. Defaults to `startProblem` on the recorded home. */
  startProblem?: () => Promise<string | undefined>;
};

/** Groups this user has, by name, that a process's /proc status does not carry. */
export function groupsMissingFrom(procStatus: string, mine: readonly number[], groupFile: string): string[] {
  const line = procStatus.split("\n").find(entry => entry.startsWith("Groups:"));
  if (!line) return [];
  const theirs = new Set(line.slice("Groups:".length).trim().split(/\s+/).filter(Boolean).map(Number));
  const names = new Map(groupFile.split("\n").map(entry => entry.split(":")).filter(fields => fields.length >= 3)
    .map(fields => [Number(fields[2]), fields[0]!] as const));
  return [...new Set(mine)].filter(gid => !theirs.has(gid)).map(gid => names.get(gid) ?? String(gid));
}

/**
 * A missing kvm group does not matter when /dev/kvm grants this user access another way, as an ACL does.
 * A transient unit has the service's credentials, so it answers for the service.
 */
export async function groupsThatMatter(missing: readonly string[], run: CommandRunner): Promise<string[]> {
  if (!missing.includes("kvm")) return [...missing];
  const probe = await run("systemd-run", ["--user", "--wait", "--pipe", "--quiet", "--collect", "sh", "-c", "test -r /dev/kvm && test -w /dev/kvm"])
    .catch(() => ({ code: 1 }));
  return probe.code === 0 ? missing.filter(group => group !== "kvm") : [...missing];
}

async function serviceMissingGroups(run: CommandRunner): Promise<string[]> {
  const shown = await run("systemctl", ["--user", "show", "fabric.service", "--property=MainPID", "--value"]);
  const pid = Number(shown.stdout.trim());
  if (shown.code !== 0 || !Number.isInteger(pid) || pid <= 0) return [];
  try {
    return await groupsThatMatter(groupsMissingFrom(await readFile(`/proc/${pid}/status`, "utf8"), process.getgroups?.() ?? [],
      await readFile("/etc/group", "utf8")), run);
  } catch {
    return [];
  }
}

function groupWarning(missing: readonly string[], uid: number): string | undefined {
  if (missing.length === 0) return undefined;
  const which = missing.join(", ");
  const kvm = missing.includes("kvm") ? " Without kvm, guests run in Wasm instead of the native VM." : "";
  return `The service lacks your group membership in ${which}: systemd --user started before you joined, and services inherit its groups.${kvm} ` +
    `Restart the user manager with sudo systemctl restart user@${uid}.service (this stops your other user services), or reboot.`;
}

export function serviceLayout(input: {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  uid?: number;
} = {}): ServiceLayout {
  const platform = input.platform ?? process.platform;
  const homeDirectory = input.homeDirectory ?? homedir();
  const uid = input.uid ?? process.getuid?.() ?? 0;
  if (platform === "linux") {
    return {
      platform,
      homeDirectory,
      uid,
      unitPath: join(homeDirectory, ".config/systemd/user/fabric.service"),
      recordPath: join(homeDirectory, ".config/fabric/service.json"),
      logPath: join(homeDirectory, ".local/state/fabric/service.log"),
    };
  }
  if (platform === "darwin") {
    return {
      platform,
      homeDirectory,
      uid,
      plistPath: join(homeDirectory, "Library/LaunchAgents/fabric.plist"),
      recordPath: join(homeDirectory, "Library/Application Support/fabric/service.json"),
      logPath: join(homeDirectory, "Library/Logs/fabric/service.log"),
    };
  }
  throw new UsageError("fabric service supports Linux systemd user services and macOS launch agents.");
}

function field(value: object, key: string): unknown {
  return Reflect.get(value, key);
}

function stringField(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`The Fabric service record needs a ${name}.`);
  return value;
}

export function parseServiceRecord(value: unknown): ServiceRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("The Fabric service record is not an object.");
  if (field(value, "schema") !== 1) throw new Error("The Fabric service record schema is not 1.");
  const command = field(value, "command");
  if (command !== "up" && command !== "join") throw new Error("The Fabric service record command must be up or join.");
  const listed = field(value, "args");
  if (!Array.isArray(listed)) throw new Error("The Fabric service record args must be strings.");
  const args: string[] = [];
  for (const arg of listed) {
    if (typeof arg !== "string") throw new Error("The Fabric service record args must be strings.");
    args.push(arg);
  }
  return {
    schema: 1,
    command,
    args,
    home: stringField(field(value, "home"), "home"),
    cwd: stringField(field(value, "cwd"), "cwd"),
    execPath: stringField(field(value, "execPath"), "execPath"),
    cli: stringField(field(value, "cli"), "cli"),
    logPath: stringField(field(value, "logPath"), "logPath"),
  };
}

export async function readServiceRecord(path: string): Promise<ServiceRecord> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") throw new Error("No Fabric service is installed for this user.");
    throw error;
  }
  try {
    return parseServiceRecord(JSON.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("The Fabric service record is not valid JSON.");
    throw error;
  }
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.some(arg => arg === flag || arg.startsWith(`${flag}=`));
}

export function parseServiceInstall(args: readonly string[]): { command: "up" | "join"; args: string[] } {
  const [command, ...rest] = args;
  if (command !== "up" && command !== "join") throw new UsageError(`fabric service install needs up or join.\nUsage\n${serviceUsage}`);
  try {
    parseArgs({ args: rest, options: providerFlagOptions });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if ((command === "up" && hasFlag(rest, "--invite-file")) || (command === "join" && hasFlag(rest, "--fabric-name"))) {
    throw new UsageError("Use an invite to choose the fabric when joining");
  }
  return { command, args: rest };
}

/** Args the service passes to up or join. A saved join no longer carries the spent invite. */
export function providerArgs(record: Pick<ServiceRecord, "command" | "args">, membershipSaved: boolean): string[] {
  if (record.command !== "join" || !membershipSaved) return [...record.args];
  const args: string[] = [];
  for (let i = 0; i < record.args.length; i++) {
    const arg = record.args[i];
    if (arg === undefined) continue;
    if (arg === "--invite-file") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--invite-file=")) continue;
    args.push(arg);
  }
  return args;
}

// systemd expands % specifiers in every setting and $ variables in ExecStart.
function systemdArg(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/%/g, "%%")}"`;
}

function execArg(value: string): string {
  return systemdArg(value).replace(/\$/g, "$$$$");
}

// WorkingDirectory takes a bare absolute path: systemd does not unquote it.
function workingDirectory(path: string): string {
  if (!path.startsWith("/") || /[\n\r]/.test(path)) throw new Error("The service working directory must be an absolute path without newlines.");
  return path.replace(/%/g, "%%");
}

function logAssignment(path: string): string {
  if (/[\n\r"]/.test(path)) throw new Error("The service log path cannot contain quotes or newlines.");
  return path.replace(/%/g, "%%");
}

export function systemdUnit(record: ServiceRecord, recordPath: string): string {
  const argv = [record.execPath, record.cli, "service", "run", "--record", recordPath];
  const log = logAssignment(record.logPath);
  return `[Unit]
Description=Fabric provider

[Service]
Type=simple
Environment=${systemdArg(`FABRIC_HOME=${record.home}`)}
WorkingDirectory=${workingDirectory(record.cwd)}
ExecStart=${argv.map(execArg).join(" ")}
Restart=on-failure
RestartSec=5
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function launchdPlist(record: ServiceRecord, recordPath: string): string {
  const argv = [record.execPath, record.cli, "service", "run", "--record", recordPath];
  const args = argv.map(arg => `    <string>${xml(arg)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>fabric</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FABRIC_HOME</key>
    <string>${xml(record.home)}</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${xml(record.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(record.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(record.logPath)}</string>
</dict>
</plist>
`;
}

async function defaultRun(file: string, args: readonly string[]): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execute(file, [...args], { encoding: "utf8" });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error === "object" && error !== null && typeof Reflect.get(error, "code") === "number") {
      const stdout = Reflect.get(error, "stdout");
      const stderr = Reflect.get(error, "stderr");
      return {
        code: Reflect.get(error, "code"),
        stdout: typeof stdout === "string" ? stdout : "",
        stderr: typeof stderr === "string" ? stderr : "",
      };
    }
    throw error;
  }
}

async function must(run: CommandRunner, file: string, args: readonly string[]) {
  const result = await run(file, args);
  if (result.code !== 0) {
    const detail = `${result.stderr}${result.stdout}`.trim();
    throw new Error(`${file} ${args.join(" ")} failed${detail ? `. ${detail}` : "."}`);
  }
}

// systemctl enable --now succeeds for a unit systemd refused to parse, so confirm it loaded.
async function mustLoad(run: CommandRunner) {
  const shown = await run("systemctl", ["--user", "show", "fabric.service", "--property=LoadState", "--value"]);
  if (shown.code === 0 && shown.stdout.trim() === "loaded") return;
  const status = await run("systemctl", ["--user", "--no-pager", "status", "fabric.service"]);
  throw new Error(`systemd did not load fabric.service.\n${`${status.stdout}${status.stderr}`.trim()}`);
}

async function writeText(path: string, data: string, mode: number) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, { mode });
  await chmod(path, mode);
}

function layoutOf(deps: ServiceDeps): ServiceLayout {
  return deps.paths ?? serviceLayout();
}

function runnerOf(deps: ServiceDeps): CommandRunner {
  return deps.run ?? defaultRun;
}

async function membershipSaved(home: string): Promise<boolean> {
  try {
    await access(join(home, savedState.enrollment.file));
    return true;
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return false;
    throw error;
  }
}

type Linger = "yes" | "no" | "unknown";

async function lingerState(run: CommandRunner, uid: number): Promise<Linger> {
  const result = await run("loginctl", ["show-user", String(uid), "--property=Linger"]);
  const value = /^Linger=(yes|no)$/m.exec(result.stdout)?.[1];
  if (result.code !== 0 || (value !== "yes" && value !== "no")) return "unknown";
  return value;
}

function installedMessage(layout: ServiceLayout, record: ServiceRecord, linger: Linger): string {
  const where = layout.platform === "linux"
    ? "Installed ~/.config/systemd/user/fabric.service and started it with systemctl --user enable --now."
    : `Installed ~/Library/LaunchAgents/fabric.plist and loaded it with launchctl bootstrap gui/${layout.uid}.`;
  const recorded = `It runs ${record.command} with FABRIC_HOME ${record.home}.`;
  if (layout.platform === "darwin" || linger === "yes") return `${where}\n${recorded}`;
  const hint = linger === "no"
    ? "Linger is off, so this service stops at logout. Run loginctl enable-linger to keep it running."
    : "Linger could not be read. If this service should survive logout, run loginctl enable-linger.";
  return `${where}\n${recorded}\n${hint}`;
}

function recordFrom(parsed: { command: "up" | "join"; args: string[] }, deps: ServiceDeps, layout: ServiceLayout): ServiceRecord {
  return {
    schema: 1,
    command: parsed.command,
    args: parsed.args,
    home: resolve(deps.fabricHome ?? fabricHome()),
    cwd: resolve(deps.cwd ?? process.cwd()),
    execPath: deps.execPath ?? process.execPath,
    cli: mainModule,
    logPath: layout.logPath,
  };
}

/**
 * Why a provider started from this build with this home would exit at once, or undefined when it would not.
 * Two real installs did: one from a checkout that was never built, and one whose build could not parse a saved file
 * an earlier build wrote.
 */
export async function startProblem(home: string, buildDir = nodeBuildDir): Promise<string | undefined> {
  const unreadable = await unreadableSavedState(home);
  if (unreadable) {
    return `This build cannot read ${unreadable}. The service would restart in a loop. `
      + "Migrate the file to the shape this build writes, or install the build that wrote it.";
  }
  if (!existsSync(join(buildDir, "mf-manifest.json"))) {
    return `Fabric has no build at ${buildDir}, so the service could not start.${installed ? "" : " Run npm run build, then install again."}`;
  }
  return undefined;
}

export async function installService(args: readonly string[], deps: ServiceDeps = {}): Promise<string> {
  const parsed = parseServiceInstall(args);
  const layout = layoutOf(deps);
  const run = runnerOf(deps);
  const record = recordFrom(parsed, deps, layout);
  // Refuse before anything is written or restarted. A provider that cannot start is restarted every five seconds.
  const problem = await (deps.startProblem ?? (() => startProblem(record.home)))();
  if (problem) throw new Error(problem);
  await mkdir(dirname(layout.logPath), { recursive: true });
  await writeText(layout.recordPath, `${JSON.stringify(record, null, 2)}\n`, 0o600);
  if (layout.platform === "linux") {
    const replacing = existsSync(layout.unitPath);
    await writeText(layout.unitPath, systemdUnit(record, layout.recordPath), 0o644);
    await must(run, "systemctl", ["--user", "daemon-reload"]);
    await must(run, "systemctl", ["--user", "enable", "--now", "fabric.service"]);
    if (replacing) await must(run, "systemctl", ["--user", "restart", "fabric.service"]);
    await mustLoad(run);
    const warning = groupWarning(await (deps.missingGroups ?? (() => serviceMissingGroups(run)))(), layout.uid);
    const message = installedMessage(layout, record, await lingerState(run, layout.uid));
    return warning ? `${message}\n${warning}` : message;
  }
  await writeText(layout.plistPath, launchdPlist(record, layout.recordPath), 0o644);
  await run("launchctl", ["bootout", `gui/${layout.uid}`, layout.plistPath]);
  await must(run, "launchctl", ["bootstrap", `gui/${layout.uid}`, layout.plistPath]);
  return installedMessage(layout, record, "yes");
}

export async function uninstallService(deps: ServiceDeps = {}): Promise<string> {
  const layout = layoutOf(deps);
  const run = runnerOf(deps);
  if (layout.platform === "linux") {
    await must(run, "systemctl", ["--user", "disable", "--now", "fabric.service"]);
    await rm(layout.unitPath, { force: true });
  } else {
    await must(run, "launchctl", ["bootout", `gui/${layout.uid}`, layout.plistPath]);
    await rm(layout.plistPath, { force: true });
  }
  await rm(layout.recordPath, { force: true });
  return "Removed the Fabric service.";
}

export async function serviceStatus(deps: ServiceDeps = {}): Promise<CommandResult> {
  const layout = layoutOf(deps);
  await readServiceRecord(layout.recordPath);
  const run = runnerOf(deps);
  if (layout.platform === "linux") {
    const status = await run("systemctl", ["--user", "--no-pager", "status", "fabric.service"]);
    const warning = groupWarning(await (deps.missingGroups ?? (() => serviceMissingGroups(run)))(), layout.uid);
    return warning ? { ...status, stdout: `${status.stdout}${status.stdout.endsWith("\n") || !status.stdout ? "" : "\n"}${warning}\n` } : status;
  }
  return run("launchctl", ["print", `gui/${layout.uid}/fabric`]);
}

export function lastLines(text: string, count: number): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const tail = lines.slice(-count);
  return tail.length ? `${tail.join("\n")}\n` : "";
}

export async function serviceLogText(deps: ServiceDeps = {}, lines = 50): Promise<string> {
  const record = await readServiceRecord(layoutOf(deps).recordPath);
  let text: string;
  let clipped = false;
  try {
    await using log = await open(record.logPath, "r");
    const limit = 256 * 1024;
    const { size } = await log.stat();
    const start = Math.max(0, size - limit);
    // Read one preceding byte to tell whether the window begins on a line boundary.
    const prefix = start > 0 ? 1 : 0;
    const buffer = Buffer.allocUnsafe(size - start + prefix);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await log.read(buffer, offset, buffer.length - offset, start - prefix + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    let from = prefix;
    if (prefix) {
      // The suffix may begin midway through a multibyte code point.
      while (from < offset && (buffer[from]! & 0xc0) === 0x80) from++;
    }
    text = buffer.toString("utf8", from, offset);
    if (prefix && text.length) {
      const available = text.split("\n").length - Number(text.endsWith("\n"));
      clipped = available < lines || (available === lines && buffer[0] !== 0x0a);
    }
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") throw new Error("The Fabric service has not written a log yet.");
    throw error;
  }
  if (text.length === 0) throw new Error("The Fabric service has not written a log yet.");
  return `${clipped ? "[Earlier log text omitted by the 256 KiB limit]\n" : ""}${lastLines(text, lines)}`;
}

/**
 * A service manager starts the provider with a short PATH that leaves out the directory of the Node that runs it.
 * A provider starts commands for its members, such as workspace jobs, and those look `node` up on PATH.
 */
export function servicePath(execPath: string, current = process.env.PATH ?? ""): string {
  const node = dirname(execPath);
  return [node, ...current.split(delimiter).filter(entry => entry && entry !== node)].join(delimiter);
}

export async function runInstalledService(recordPath: string): Promise<number> {
  const record = await readServiceRecord(recordPath);
  process.env.FABRIC_HOME = record.home;
  process.env.PATH = servicePath(record.execPath);
  try {
    await access(record.cwd);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") throw new Error(`The recorded working directory does not exist: ${record.cwd}`);
    throw error;
  }
  process.chdir(record.cwd);
  const saved = await membershipSaved(record.home);
  return (await import("./membership.ts")).membershipCommand(record.command, providerArgs(record, saved));
}

function isAction(value: string): value is Action {
  return (actions as readonly string[]).includes(value);
}

export async function serviceCommand(args: string[], deps: ServiceDeps = {}): Promise<number> {
  const [action, ...rest] = args;
  if (action === undefined) throw new UsageError(`Usage\n${serviceUsage}`);
  if (!isAction(action)) throw new UsageError(`Unknown fabric service command "${action}".\nUsage\n${serviceUsage}`);
  switch (action) {
    case "install": {
      process.stdout.write(`${await installService(rest, deps)}\n`);
      return 0;
    }
    case "status": {
      if (rest.length) throw new UsageError("fabric service status takes no arguments.");
      const result = await serviceStatus(deps);
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      return result.code;
    }
    case "logs": {
      if (rest.length) throw new UsageError("fabric service logs takes no arguments.");
      process.stdout.write(await serviceLogText(deps));
      return 0;
    }
    case "uninstall": {
      if (rest.length) throw new UsageError("fabric service uninstall takes no arguments.");
      process.stdout.write(`${await uninstallService(deps)}\n`);
      return 0;
    }
    case "run": {
      let recordPath: string | undefined;
      try {
        const value = parseArgs({ args: rest, options: { record: { type: "string" } } }).values.record;
        if (typeof value !== "string" && value !== undefined) throw new UsageError("--record needs a path.");
        recordPath = value;
      } catch (error) {
        if (error instanceof UsageError) throw error;
        throw new UsageError(error instanceof Error ? error.message : String(error));
      }
      return runInstalledService(recordPath ?? layoutOf(deps).recordPath);
    }
    default: {
      const unknown: never = action;
      throw new UsageError(`Unknown fabric service command "${unknown}".`);
    }
  }
}
