import { execFile } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { access, chmod, link, lstat, mkdir, mkdtemp, open, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import { decodeJsonText } from "@fabric/contract";
import { membershipBodyLimit } from "@fabric/contract/membership";
import { certificateIdentity, readMembershipBody } from "@fabric/contract/membership-tls";
import { fabricHome, privateRead } from "@fabric/provider/provider-identity";
import { savedState, unreadableSavedState } from "@fabric/provider/saved-state";
import { errorMessage } from "@fabric/contract/wire";
import { shellQuote } from "./shell-quote.ts";
import { buildDir, installed, mainModule, nativeImageDir, nodeBuildDir } from "./build-dir.ts";
import { managedInstall, type ManagedInstall } from "./managed-install.ts";
import { parseProviderOptions } from "./provider-options.ts";
import { requestControl } from "./control-socket.ts";
import { defaultRetireMs } from "./supervised.ts";
import type { HandoverResult } from "./supervised.ts";
import { serviceUsage, UsageError } from "./usage.ts";

const execute = promisify(execFile);

const actions = ["install", "restart", "status", "logs", "uninstall", "run", "apply-update"] as const;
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
  buildDir?: string;
  nativeImageDir?: string;
};

export type ServiceDeps = {
  run?: CommandRunner;
  paths?: ServiceLayout;
  fabricHome?: string;
  execPath?: string;
  cwd?: string;
  fresh?: boolean;
  managed?: ManagedInstall;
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

function isMissing(error: unknown) {
  return error instanceof Error && Reflect.get(error, "code") === "ENOENT";
}

function recordedInstallCommand(record: ServiceRecord): string {
  const command = [record.command, ...record.args].map(shellQuote).join(" ");
  return `cd ${shellQuote(record.cwd)} && FABRIC_HOME=${shellQuote(record.home)} fabric service install ${command}`;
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
    ...(field(value, "buildDir") !== undefined && { buildDir: stringField(field(value, "buildDir"), "buildDir") }),
    ...(field(value, "nativeImageDir") !== undefined && { nativeImageDir: stringField(field(value, "nativeImageDir"), "nativeImageDir") }),
  };
}

export async function readServiceRecord(path: string): Promise<ServiceRecord> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) throw new Error("No Fabric service is installed for this user.");
    throw error;
  }
  const decoded = decodeJsonText(text);
  if (!decoded.ok) throw new Error("The Fabric service record is not valid JSON.");
  return parseServiceRecord(decoded.value);
}

export function parseServiceInstall(args: readonly string[]): { command: "up" | "join"; args: string[] } {
  const [command, ...rest] = args;
  if (command !== "up" && command !== "join") throw new UsageError(`fabric service install needs up or join.\nUsage\n${serviceUsage}`);
  try {
    parseProviderOptions(command, rest);
  } catch (error) {
    throw new UsageError(errorMessage(error));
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

function serviceEnvironment(record: ServiceRecord) {
  return Object.entries({ FABRIC_HOME: record.home,
    ...(record.buildDir && { UNKERNEL_BUILD_DIR: record.buildDir }),
    ...(record.nativeImageDir && { FABRIC_NATIVE_IMAGE_DIR: record.nativeImageDir }),
  });
}

function serviceArgv(record: ServiceRecord, recordPath: string) {
  return [record.execPath, record.cli, "service", "run", "--record", recordPath];
}

export function systemdUnit(record: ServiceRecord, recordPath: string): string {
  const argv = serviceArgv(record, recordPath);
  const log = logAssignment(record.logPath);
  return `[Unit]
Description=Fabric provider

[Service]
Type=simple
${serviceEnvironment(record).map(([key, value]) => `Environment=${systemdArg(`${key}=${value}`)}`).join("\n")}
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

/** Without a ProcessType launchd throttles CPU and I/O, which delays every file call a guest makes to its provider. */
export function launchdPlist(record: ServiceRecord, recordPath: string): string {
  const args = serviceArgv(record, recordPath).map(arg => `    <string>${xml(arg)}</string>`).join("\n");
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
${serviceEnvironment(record).map(([key, value]) => `    <key>${key}</key>\n    <string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xml(record.cwd)}</string>
  <key>ProcessType</key>
  <string>Interactive</string>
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

/**
 * Guests are children of the service. By default systemd stops a whole service when the kernel kills one of its processes
 * for memory, which would end every other guest. This is a drop-in because builds refuse a unit file that differs from the
 * one they would write, and an update or a rollback leaves both versions working with the same files.
 */
const oomPolicy = "[Service]\nOOMPolicy=continue\n";
const oomPolicyPath = (layout: LinuxLayout) => join(`${layout.unitPath}.d`, "10-fabric-oom.conf");

/** Whether the drop-in changed. It reaches a running service at the manager's next daemon-reload, without a restart. */
async function writeOomPolicy(layout: ServiceLayout) {
  if (layout.platform !== "linux") return false;
  const path = oomPolicyPath(layout);
  if (await readFile(path, "utf8").catch(() => undefined) === oomPolicy) return false;
  await writeText(path, oomPolicy, 0o644);
  return true;
}

async function createServiceFiles(files: readonly { path: string; data: string; mode: number }[]) {
  const created = [];
  await using temps = new AsyncDisposableStack();
  try {
    for (const { path, data, mode } of files) {
      await mkdir(dirname(path), { recursive: true });
      const dir = await mkdtemp(join(dirname(path), ".fabric-install-"));
      temps.defer(() => rm(dir, { force: true, recursive: true }));
      const source = join(dir, "file");
      await writeText(source, data, mode);
      const info = await lstat(source);
      await link(source, path);
      created.push({ path, info });
    }
  } catch (error) {
    for (const { path, info } of created) {
      const current = await lstat(path).catch(() => undefined);
      if (current?.ino === info.ino && current.dev === info.dev) await rm(path, { force: true });
    }
    throw error;
  }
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
    if (isMissing(error)) return false;
    throw error;
  }
}

async function serviceGroupWarning(deps: ServiceDeps, run: CommandRunner, uid: number) {
  return groupWarning(await (deps.missingGroups ?? (() => serviceMissingGroups(run)))(), uid);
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

type ServiceProgram = Pick<ServiceRecord, "execPath" | "cli" | "buildDir" | "nativeImageDir">;

/** What a service runs from a managed installation: paths inside it that `fabric update` swaps in place. */
export function managedProgram(install: Pick<ManagedInstall, "installDir">): ServiceProgram {
  return {
    execPath: join(install.installDir, "runtime/bin/node"),
    cli: join(install.installDir, "app/node_modules/@fabric/cli/dist/cli/main.mjs"),
  };
}

async function serviceProgram(deps: ServiceDeps): Promise<ServiceProgram> {
  const install = deps.managed ?? await managedInstall(mainModule);
  if (install) return managedProgram(install);
  if (installed) {
    throw new Error("Direct service install needs an installation made by install.sh. From a signed npm preview, use fabric init or fabric add --invite-file FILE.");
  }
  return {
    execPath: deps.execPath ?? process.execPath,
    cli: mainModule,
    ...(process.env.UNKERNEL_BUILD_DIR && { buildDir }),
    ...(process.env.FABRIC_NATIVE_IMAGE_DIR && { nativeImageDir }),
  };
}

async function recordFrom(parsed: { command: "up" | "join"; args: string[] }, deps: ServiceDeps, layout: ServiceLayout): Promise<ServiceRecord> {
  return {
    schema: 1,
    command: parsed.command,
    args: parsed.args,
    home: resolve(deps.fabricHome ?? fabricHome()),
    cwd: resolve(deps.cwd ?? process.cwd()),
    logPath: layout.logPath,
    ...await serviceProgram(deps),
  };
}

/**
 * Why a provider started from this build with this home would exit at once, or undefined when it would not.
 * Two real installs did: one from a checkout that was never built, and one whose build could not parse a saved file
 * an earlier build wrote.
 */
export async function startProblem(home: string, buildDir = nodeBuildDir, provider?: Pick<ServiceRecord, "command" | "args">): Promise<string | undefined> {
  const unreadable = await unreadableSavedState(home);
  if (unreadable) {
    return `This build cannot read ${unreadable}. The service would restart in a loop. `
      + "Migrate the file to the shape this build writes, or install the build that wrote it.";
  }
  const seed = join(home, savedState.authority.file);
  const joined = join(home, savedState.enrollment.file);
  const authority = existsSync(seed) ? savedState.authority.parse(await privateRead(seed)) : undefined;
  const member = existsSync(joined) ? savedState.enrollment.parse(await privateRead(joined)) : undefined;
  if (authority && member) {
    return `Both seed and member state exist in ${home}. Check FABRIC_HOME before starting the service.`;
  }
  if (provider) {
    const { values } = parseProviderOptions(provider.command, provider.args);
    if (provider.command === "up" && member) return "This home is already a member. Use fabric service install join to resume it.";
    if (provider.command === "join" && authority) return "This home owns a fabric. Use fabric service install up to resume it.";
    if (provider.command === "join" && !member && !values["invite-file"]) return "The first join needs --invite-file FILE.";
    if (authority && values["fabric-name"] && authority.fabricName !== values["fabric-name"]) {
      return `This home owns fabric ${authority.fabricName}. Check --fabric-name and FABRIC_HOME.`;
    }
  }
  const owner = authority?.self.id ?? member?.access.id;
  if (owner) {
    // providerIdentity would create a new key on a machine with an incomplete backup.
    const path = join(home, "identity.pem");
    try {
      const pem = await privateRead(path);
      if (certificateIdentity(pem) !== owner || !new X509Certificate(pem).checkPrivateKey(createPrivateKey(pem))) {
        return `The identity at ${path} does not match the saved enrollment. Restore the original identity for ${owner}.`;
      }
    } catch {
      return `Cannot read the saved identity at ${path}. Check FABRIC_HOME and restore the original owner-only identity for ${owner}.`;
    }
  }
  if (!existsSync(join(buildDir, "mf-manifest.json"))) {
    return `Fabric has no build at ${buildDir}, so the service could not start.${installed ? "" : " Run npm run build, then install again."}`;
  }
  return undefined;
}

export function serviceFile(layout: ServiceLayout) {
  return layout.platform === "linux" ? layout.unitPath : layout.plistPath;
}

/** A saved record without its unit can outlive both the provider and the manager's cached definition. */
async function missingServiceRecovery(layout: ServiceLayout, record: ServiceRecord, run: CommandRunner) {
  const file = serviceFile(layout);
  const linux = layout.platform === "linux";
  const agent = `gui/${layout.uid}/fabric`;
  const headline = `The service record at ${layout.recordPath} is intact, but ${file} is missing.`;
  const inspect = linux ? "systemctl --user show fabric.service --property=LoadState --property=FragmentPath"
    : `launchctl print ${agent}`;
  const check = `Verify ownership and compare the recorded command and path with the manager's entry.\n  ${inspect}`;
  const restore = `Once the manager no longer lists the service, restore it from the same installation.\n  ${recordedInstallCommand(record)}`;

  const result = await (linux
    ? run("systemctl", ["--user", "show", "fabric.service", "--property=LoadState", "--property=FragmentPath"])
    : run("launchctl", ["print", agent])).catch(() => undefined);
  const state = linux && result?.code === 0 ? /^(?:LoadState=)?(loaded|not-found)$/m.exec(result.stdout)?.[1] : undefined;
  if (linux ? state === "not-found" : result?.code === 113) return;
  if (!result || result.code !== 0 || linux && state !== "loaded") {
    return `${headline} Could not check the ${linux ? "systemd user manager" : "launchd GUI session"}.\n${check}`;
  }
  const path = (linux ? /^FragmentPath=(.+)$/m : /^\s*path\s*=\s*(.+)$/m).exec(result.stdout)?.[1]?.trim().replace(/ \(deleted\)$/, "");
  if (!path) return `${headline} The service is loaded but its path is unknown.\n${check}`;
  if (path !== file) return `${headline} The manager points to a different file at ${path}. Inspect that service before changing anything.`;
  const clear = linux
    ? "Reload the manager with systemctl --user daemon-reload. If the unit remains loaded, stopping it interrupts active jobs. " +
      "When ready, run systemctl --user stop fabric.service and repeat the reload."
    : `Unloading the cached agent interrupts active jobs. When ready, run launchctl bootout ${agent}.`;
  return `${headline} The manager still has it loaded.\n${check}\nOnly if both match, proceed with recovery. ${clear}\n${restore}`;
}

function serviceDefinition(layout: ServiceLayout, record: ServiceRecord) {
  return layout.platform === "linux" ? systemdUnit(record, layout.recordPath) : launchdPlist(record, layout.recordPath);
}

async function serviceEntry(path: string) {
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.nlink !== 1) throw new Error(`Inspect ${path} before changing the service. Expected a regular file without links.`);
    return entry;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** A unit name alone does not establish that Fabric installed the service. */
async function serviceFiles(layout: ServiceLayout) {
  const file = serviceFile(layout);
  const [definition, saved] = await Promise.all([serviceEntry(file), serviceEntry(layout.recordPath)]);
  if (!saved) {
    if (definition) throw new Error(`Found ${file} without a Fabric service record. Check who owns the service before changing it.`);
    return;
  }
  const record = await readServiceRecord(layout.recordPath);
  if (definition && await readFile(file, "utf8") !== serviceDefinition(layout, record)) {
    throw new Error(`The service file ${file} differs from the recorded Fabric service. Inspect it before changing the service.`);
  }
  return { record, complete: Boolean(definition) };
}

export async function existingService(layout: ServiceLayout, run: CommandRunner = defaultRun): Promise<ServiceRecord | undefined> {
  const files = await serviceFiles(layout);
  if (files && !files.complete) {
    throw new Error(await missingServiceRecovery(layout, files.record, run) ??
      `The service record at ${layout.recordPath} is intact, but ${serviceFile(layout)} is missing. Restore it with the same installation.\n  ${recordedInstallCommand(files.record)}`);
  }
  return files?.record;
}

export function serviceRecovery(layout: ServiceLayout) {
  const start = layout.platform === "linux"
    ? "systemctl --user daemon-reload && systemctl --user enable --now fabric.service"
    : `launchctl bootstrap gui/${layout.uid} "$HOME/Library/LaunchAgents/fabric.plist"`;
  return `Check fabric service status and fabric service logs. If this is your intended service and it is unloaded, run\n  ${start}`;
}

/** Check before spending an invite, and again immediately before publishing the service files. */
export async function checkFreshService(layout: ServiceLayout, run: CommandRunner = defaultRun) {
  const linux = layout.platform === "linux";
  const manager = linux ? "systemd user manager" : "launchd GUI session";
  const hint = linux ? "Log in with a systemd user session." : "Log in to the macOS desktop with this account.";
  try {
    if (linux) await must(run, "systemctl", ["--user", "show", "--property=Version", "--value"]);
    else await must(run, "launchctl", ["print-disabled", `gui/${layout.uid}`]);
    const loaded = linux ? await run("systemctl", ["--user", "show", "fabric.service", "--property=LoadState", "--value"])
      : await run("launchctl", ["print", `gui/${layout.uid}/fabric`]);
    if (linux ? loaded.stdout.trim() === "not-found" : loaded.code === 113) return;
    if (loaded.code !== 0) throw new Error(loaded.stderr.trim() || `Service lookup exited with ${loaded.code}.`);
  } catch (error) {
    throw new Error(`Could not check the ${manager}. ${hint} ${error instanceof Error ? error.message : error}`, { cause: error });
  }
  throw new Error("A Fabric service already exists in the user service manager. Check fabric service status.");
}

export async function installService(args: readonly string[], deps: ServiceDeps = {}): Promise<string> {
  const parsed = parseServiceInstall(args);
  const layout = layoutOf(deps);
  const run = runnerOf(deps);
  const record = await recordFrom(parsed, deps, layout);
  // Refuse before anything is written or restarted. A provider that cannot start is restarted every five seconds.
  const problem = await (deps.startProblem ?? (() => startProblem(record.home, nodeBuildDir, record)))();
  if (problem) throw new Error(problem);
  const previous = deps.fresh ? undefined : await serviceFiles(layout);
  if (previous && previous.record.home !== record.home) {
    throw new Error(`The installed service uses FABRIC_HOME ${previous.record.home}. Check FABRIC_HOME before changing the service.`);
  }
  if (previous && !previous.complete && !isDeepStrictEqual(previous.record, record)) {
    throw new Error(`The service definition is missing. Restore it with the same installation and settings recorded in ${layout.recordPath}.`);
  }
  if (previous && !previous.complete) {
    const recovery = await missingServiceRecovery(layout, previous.record, run);
    if (recovery) throw new Error(recovery);
  }
  if (!previous?.complete) await checkFreshService(layout, run);
  await mkdir(dirname(layout.logPath), { recursive: true });
  const [saved, definition] = serviceFileContents(layout, record);
  if (!previous?.complete) await createServiceFiles(previous ? [definition] : [saved, definition]);
  else await saveService(layout, record);
  await writeOomPolicy(layout);
  return activateService(layout, record, run, deps, Boolean(previous?.complete)).catch(error => {
    if (previous?.complete) throw error;
    throw new Error(`${error instanceof Error ? error.message : error}\nThe service files were saved. ${serviceRecovery(layout)}`, { cause: error });
  });
}

function serviceFileContents(layout: ServiceLayout, record: ServiceRecord) {
  return [
    { path: layout.recordPath, data: `${JSON.stringify(record, null, 2)}\n`, mode: 0o600 },
    { path: serviceFile(layout), data: serviceDefinition(layout, record), mode: 0o644 },
  ] as const;
}

/** Rewrites the record and the definition of an installed service. The manager reads the definition at its next restart. */
export async function saveService(layout: ServiceLayout, record: ServiceRecord, run?: CommandRunner) {
  for (const { path, data, mode } of serviceFileContents(layout, record)) await writeText(path, data, mode);
  if (run && layout.platform === "linux") await must(run, "systemctl", ["--user", "daemon-reload"]);
}

/**
 * Points an installed service at the managed installation, keeping its command, arguments, home and log.
 * Returns undefined when no service is installed, and the replaced record when the service ran something else.
 * A provider keeps running its previous build until a handover or a restart.
 */
export async function adoptManagedInstall(install: Pick<ManagedInstall, "installDir">, deps: ServiceDeps = {}) {
  const layout = layoutOf(deps);
  const files = await serviceFiles(layout);
  if (!files?.complete) return undefined;
  const { buildDir: _build, nativeImageDir: _image, execPath: _node, cli: _cli, ...kept } = files.record;
  const record: ServiceRecord = { ...kept, ...managedProgram(install) };
  const protectedNow = await writeOomPolicy(layout);
  if (isDeepStrictEqual(record, files.record)) {
    if (protectedNow) await must(runnerOf(deps), "systemctl", ["--user", "daemon-reload"]);
    return { record };
  }
  await saveService(layout, record, runnerOf(deps));
  return { record, replaced: files.record };
}

/** Puts back a record that `adoptManagedInstall` replaced. */
export async function restoreService(record: ServiceRecord, deps: ServiceDeps = {}) {
  await saveService(layoutOf(deps), record, runnerOf(deps));
}

/**
 * Asks the running provider's service to start the installed build beside it. The new build takes all new work, and the
 * old one exits when its jobs end or after `retireMs`. Undefined when no supervised provider answers in `home`.
 */
export async function handOver(home: string, retireMs = defaultRetireMs): Promise<HandoverResult | undefined> {
  let response;
  try {
    response = await requestControl(home, { method: "POST", path: "/handover", headers: { "content-type": "application/json" },
      body: JSON.stringify({ retireMs }) });
  } catch (error) {
    if (["ENOENT", "ECONNREFUSED"].includes(String(Reflect.get(Object(error), "code")))) return undefined;
    throw error;
  }
  // A provider that no Fabric service started, or one from before handovers, has no such request.
  if (response.statusCode === 404) { response.resume(); return undefined; }
  const reply = decodeJsonText((await readMembershipBody(response, membershipBodyLimit)).toString());
  const value = reply.ok ? Object(reply.value) : {};
  if (response.statusCode !== 200) throw new Error(String(field(value, "error") ?? `The provider answered ${response.statusCode}`));
  return { pid: Number(field(value, "pid")), version: stringField(field(value, "version"), "version") };
}

/** Moves the service to its installed build, keeping its jobs. A service without a running provider is restarted. */
export async function restartService(deps: ServiceDeps = {}, retireMs = defaultRetireMs) {
  const layout = await installedLayout(deps);
  const run = runnerOf(deps);
  if (await writeOomPolicy(layout)) await must(run, "systemctl", ["--user", "daemon-reload"]);
  const next = await handOver((await readServiceRecord(layout.recordPath)).home, retireMs);
  if (next) return `${next.version} runs as ${next.pid} and takes new work. The previous build keeps its jobs for up to ${retireMs / 60_000} minutes.`;
  if (layout.platform === "linux") {
    await must(run, "systemctl", ["--user", "daemon-reload"]);
    await must(run, "systemctl", ["--user", "restart", "fabric.service"]);
    return "Restarted fabric.service.";
  }
  // launchd keeps the definition it loaded, so a restart that reads the plist again boots the agent out first.
  await run("launchctl", ["bootout", `gui/${layout.uid}`, layout.plistPath]);
  await must(run, "launchctl", ["bootstrap", `gui/${layout.uid}`, layout.plistPath]);
  return "Restarted the fabric launch agent.";
}

async function activateService(layout: ServiceLayout, record: ServiceRecord, run: CommandRunner, deps: ServiceDeps, replacing: boolean) {
  if (layout.platform === "linux") {
    await must(run, "systemctl", ["--user", "daemon-reload"]);
    await must(run, "systemctl", ["--user", "enable", "--now", "fabric.service"]);
    if (replacing) await must(run, "systemctl", ["--user", "restart", "fabric.service"]);
    await mustLoad(run);
    const warning = await serviceGroupWarning(deps, run, layout.uid);
    const message = installedMessage(layout, record, await lingerState(run, layout.uid).catch(() => "unknown" as const));
    return warning ? `${message}\n${warning}` : message;
  }
  if (replacing) await run("launchctl", ["bootout", `gui/${layout.uid}`, layout.plistPath]);
  await must(run, "launchctl", ["bootstrap", `gui/${layout.uid}`, layout.plistPath]);
  return installedMessage(layout, record, "yes");
}

async function installedLayout(deps: ServiceDeps) {
  const layout = layoutOf(deps);
  if (!await existingService(layout, runnerOf(deps))) throw new Error("No Fabric service is installed for this user.");
  return layout;
}

export async function uninstallService(deps: ServiceDeps = {}): Promise<string> {
  const layout = await installedLayout(deps);
  const run = runnerOf(deps);
  if (layout.platform === "linux") {
    await must(run, "systemctl", ["--user", "disable", "--now", "fabric.service"]);
    await rm(layout.unitPath, { force: true });
    await rm(oomPolicyPath(layout), { force: true });
    // Someone else's drop-ins stay.
    await rmdir(`${layout.unitPath}.d`).catch(() => {});
  } else {
    await must(run, "launchctl", ["bootout", `gui/${layout.uid}`, layout.plistPath]);
    await rm(layout.plistPath, { force: true });
  }
  await rm(layout.recordPath, { force: true });
  return "Removed the Fabric service.";
}

export async function serviceStatus(deps: ServiceDeps = {}): Promise<CommandResult> {
  const layout = await installedLayout(deps);
  const run = runnerOf(deps);
  if (layout.platform === "linux") {
    const status = await run("systemctl", ["--user", "--no-pager", "status", "fabric.service"]);
    const warning = await serviceGroupWarning(deps, run, layout.uid);
    return warning ? { ...status, stdout: `${status.stdout}${status.stdout.endsWith("\n") || !status.stdout ? "" : "\n"}${warning}\n` } : status;
  }
  return run("launchctl", ["print", `gui/${layout.uid}/fabric`]);
}

function lastLines(text: string, count: number): string {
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
    if (isMissing(error)) throw new Error("The Fabric service has not written a log yet.");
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
    if (isMissing(error)) throw new Error(`The recorded working directory does not exist: ${record.cwd}`);
    throw error;
  }
  process.chdir(record.cwd);
  const { superviseProvider } = await import("./provider-supervisor.ts");
  // An update can point the record at another installation, so each build starts from the record as it is then.
  return superviseProvider(record.home, async () => {
    const { command, args, home, execPath, cli, buildDir: build, nativeImageDir: image } = await readServiceRecord(recordPath);
    if (home !== record.home) throw new Error("The recorded FABRIC_HOME changed. Restart the service through its manager.");
    return { command, args: providerArgs({ command, args }, await membershipSaved(home)), execPath, cli,
      env: { ...process.env, FABRIC_HOME: home, PATH: servicePath(execPath),
        ...(build && { UNKERNEL_BUILD_DIR: build }), ...(image && { FABRIC_NATIVE_IMAGE_DIR: image }) } };
  });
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
    case "restart": {
      if (rest.length) throw new UsageError("fabric service restart takes no arguments.");
      process.stdout.write(`${await restartService(deps)}\n`);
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
        recordPath = parseArgs({ args: rest, options: { record: { type: "string" } } }).values.record;
      } catch (error) {
        throw new UsageError(errorMessage(error));
      }
      return runInstalledService(recordPath ?? layoutOf(deps).recordPath);
    }
    case "apply-update": {
      let home: string | undefined;
      try {
        home = parseArgs({ args: rest, options: { home: { type: "string" } } }).values.home;
      } catch (error) {
        throw new UsageError(errorMessage(error));
      }
      if (!home) throw new UsageError("fabric service apply-update needs --home HOME.");
      const state = await (await import("./provider-update.ts")).applyProviderUpdate(resolve(home));
      process.stdout.write(`Update ${state.id} to ${state.commit}: ${state.phase}${state.why ? `. ${state.why}` : ""}\n`);
      return state.phase === "updated" ? 0 : 1;
    }
    default: {
      const unknown: never = action;
      throw new UsageError(`Unknown fabric service command "${unknown}".`);
    }
  }
}
