import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, mkdtemp, mkdtempDisposable, open, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable, addAbortSignal } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { evaluateGuest } from "@fabric/client/provider-pool";
import type { ProviderView } from "@fabric/contract";
import { decodeJsonText } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";
import { membershipBodyLimit, membershipName, membershipProviderId, membershipWire } from "@fabric/contract/membership";
import type { Invite, ProviderAddress } from "@fabric/contract/membership";
import { MembershipHttpError } from "@fabric/contract/membership-tls";
import { fabricHome, privateDirectory, privateRead, privateWrite, providerIdentity } from "@fabric/provider/provider-identity";
import { savedState } from "@fabric/provider/saved-state";
import { buildDir, checkoutRoot, installed, mainModule, nativeImageDir, version } from "./build-dir.ts";
import { discoverMembership, localControl } from "./enrollment.ts";
import { requireLock } from "./environment-store.ts";
import { managedInstall, managedInstallAt } from "./managed-install.ts";
import { platformPackages, published } from "./release-packages.ts";
import { jspiUnavailable } from "./local.ts";
import { checkFreshService, existingService, installService, parseServiceInstall, serviceLayout, serviceRecovery, startProblem } from "./service.ts";
import { availableForPairing, browseAvailable, checkRemoteIdentity, exists, exited, lanAddress, nearbyHost, pairingProof, pairViaSsh, remotePath, sshOptions } from "./setup-discovery.ts";
import { UsageError } from "./usage.ts";

const packageRoot = resolve(dirname(mainModule), "../..");
const installer = join(packageRoot, "install.sh");
const previewCommit = /^0\.0\.0-preview\.([a-f0-9]{40})$/.exec(version)?.[1];

async function running(home: string) {
  try { return await localControl(home, "GET", "/", membershipWire.local); }
  catch (error) {
    if (error instanceof Error && "code" in error && ["ECONNREFUSED", "ENOENT"].includes(String(error.code))) return;
    throw error;
  }
}

async function ready(home: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const active = await running(home).catch(error => {
      if (!(error instanceof MembershipHttpError && error.status === 503)) throw error;
    });
    if (active) return active;
    await delay(150, undefined, { signal });
  }
}

function sameFabric(invite: Invite, enrollment: Pick<Invite, "seed" | "fabricName">) {
  return invite.seed.id === enrollment.seed.id && invite.fabricName === enrollment.fabricName;
}

type Running = NonNullable<Awaited<ReturnType<typeof running>>>;

/** Whether a running provider has the role this command sets up and, given an invite, belongs to its fabric. */
function fits(provider: Running, command: "up" | "join", invite: Invite | undefined) {
  return (provider.self.id === provider.enrollment.seed.id) === (command === "up") && (!invite || sameFabric(invite, provider.enrollment));
}

function savedAuthority() {
  return privateRead(join(fabricHome(), savedState.authority.file)).then(membershipWire.authority);
}

async function enroll(home: string, args: string[], invite: Invite, signal: AbortSignal) {
  const scratch = await mkdtemp(join(home, ".enroll-"));
  try {
    const path = join(scratch, "invite");
    await privateWrite(path, JSON.stringify({ schema: 1, ...invite }), true);
    signal.throwIfAborted();
    const child = spawn(process.execPath, [mainModule, "join", ...args, "--invite-file", path], {
      cwd: home, env: { ...process.env, FABRIC_HOME: home,
        ...(process.env.UNKERNEL_BUILD_DIR && { UNKERNEL_BUILD_DIR: buildDir }),
        ...(process.env.FABRIC_NATIVE_IMAGE_DIR && { FABRIC_NATIVE_IMAGE_DIR: nativeImageDir }),
      }, stdio: ["ignore", "ignore", "inherit"],
    });
    const closed = exited(child);
    const stop = new AbortController();
    try {
      const active = await Promise.race([
        ready(home, AbortSignal.any([signal, stop.signal])),
        closed.then(code => { throw new Error(`Initial enrollment stopped before readiness (exit ${code}). Check fabric status before retrying.`); }),
      ]);
      if (!sameFabric(invite, active.enrollment)) throw new Error("Another fabric started in this home.");
    } finally {
      stop.abort();
      child.kill("SIGTERM");
      await closed;
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function setupLock(path: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  return requireLock(path, "Another Fabric setup is running for this user.");
}

function readyMessage(provider: Running) {
  const location = `Fabric ${provider.enrollment.fabricName} is ready at ${provider.origin}.`;
  if (!lanAddress(new URL(provider.origin).hostname)) {
    return `${location}\nThis address is local only. Use a LAN IPv4 address with --listen IPv4:PORT before adding another machine.`;
  }
  return location;
}

async function checkServicePaths(layout: ReturnType<typeof serviceLayout>) {
  const record = await existingService(layout).catch(error => {
    throw new Error(`A service already exists or its files are unavailable. ${error instanceof Error ? error.message : error}`, { cause: error });
  });
  if (record) throw new Error(`A Fabric service already exists for ${record.home}. ${serviceRecovery(layout)}`);
}

async function serviceInstallation(home: string, signal: AbortSignal) {
  const current = await managedInstall(mainModule);
  if (current) return current;
  if (!previewCommit) throw new UsageError("Use a signed npm preview for a service, or run fabric up in the foreground.");
  const prefix = join(home, "service");
  const launcher = join(prefix, "bin", "fabric");
  if (await exists(launcher)) {
    const saved = await managedInstallAt(launcher);
    const manifest = decodeJsonText(await readFile(join(saved.installDir, "app/node_modules/@fabric/cli/package.json"), "utf8"));
    if (!manifest.ok || !isRecord(manifest.value)) throw new Error(`Invalid service package in ${prefix}.`);
    const pkg = manifest.value;
    if (pkg.name !== "@fabric/cli" || pkg.version !== version) {
      throw new Error(`The service installation in ${prefix} uses ${pkg.name} ${pkg.version}. Run ${launcher} update --preview ${previewCommit} before retrying.`);
    }
    return saved;
  }
  await using staging = await mkdtempDisposable(join(home, ".service-setup-"));
  const { installSignedPreview } = await import("./update.ts");
  return await installSignedPreview(installer, prefix, staging.path, previewCommit, signal, ["ignore", "ignore", "pipe"]);
}

export async function setupProvider(command: "up" | "join", args: string[], invite: Invite | undefined, signal: AbortSignal, deps = {
  home: fabricHome(), layout: serviceLayout(), running, ready, enroll, startProblem, installService, checkFreshService,
}) {
  parseServiceInstall([command, ...args]);
  signal.throwIfAborted();
  const { home, layout } = deps;
  const active = await deps.running(home);
  if (active) {
    if (!fits(active, command, invite)) throw new Error("This provider already belongs to a different setup. Inspect fabric status.");
    return readyMessage(active);
  }
  using lock = await setupLock(join(dirname(layout.recordPath), "setup.sqlite"));
  await checkServicePaths(layout);
  await privateDirectory(home);
  const problem = jspiUnavailable() ?? await deps.startProblem(home);
  if (problem) throw new Error(problem);
  const joined = join(home, savedState.enrollment.file);
  const hasJoined = await exists(joined);
  if (command === "up" && hasJoined || command === "join" && await exists(join(home, savedState.authority.file))) {
    throw new Error("This Fabric home already serves a different enrollment role. Check fabric status.");
  }
  if (invite && hasJoined && !sameFabric(invite, membershipWire.enrollment(await privateRead(joined)))) {
    throw new Error("This Fabric home already joined another fabric.");
  }
  if (installed || (invite && !hasJoined)) await deps.checkFreshService?.(layout);
  signal.throwIfAborted();
  const managed = installed ? await serviceInstallation(home, signal) : undefined;
  const startup = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  if (invite && !hasJoined) {
    startup.throwIfAborted();
    await deps.enroll(home, args, invite, startup);
  }
  startup.throwIfAborted();
  const message = await deps.installService([command, ...args], { cwd: home, fabricHome: home, paths: layout, fresh: true, ...(managed && { managed }) });
  const provider = await deps.ready(home, startup).catch(error => {
    if (signal.aborted) throw signal.reason;
    throw new Error(`The service was installed and readiness could not be confirmed. ${serviceRecovery(layout)}`, { cause: error });
  });
  if (!fits(provider, command, invite)) throw new Error("The running provider belongs to a different setup. Check fabric status.");
  return `${message}\n${readyMessage(provider)}`;
}

const probe = remotePath + 'command -v fabric >/dev/null || exit 42; fabric help add >/dev/null';

function ssh(host: string, command: string, signal: AbortSignal, input?: Readable) {
  const child = spawn("ssh", [...sshOptions, host, command], {
    signal, stdio: [input ? "pipe" : "ignore", "inherit", "inherit"],
  });
  return Promise.allSettled([exited(child), input ? pipeline(input, child.stdin!, { signal }) : Promise.resolve()]).then(([exit, sent]) => {
    if (exit.status === "rejected") throw exit.reason;
    if (exit.value === 0 && sent.status === "rejected") throw sent.reason;
    return exit.value;
  });
}

export async function releaseArchives(directory: string) {
  const files = await readdir(directory, { withFileTypes: true });
  let releaseVersion: string | undefined;
  const core = published.map(name => {
    const matches = files.filter(entry => entry.isFile() && new RegExp(`^fabric-${name}-[a-zA-Z0-9.+-]+\\.tgz$`).test(entry.name));
    if (matches.length !== 1) throw new UsageError(`Expected one release tarball for @fabric/${name} in ${directory}.`);
    const file = matches[0]!.name;
    const suffix = file.slice(`fabric-${name}-`.length);
    releaseVersion ??= suffix;
    if (suffix !== releaseVersion) throw new UsageError(`Use tarballs from the same release. ${file} differs from fabric-${published[0]}-${releaseVersion}.`);
    return file;
  });
  const platforms = platformPackages.map(name => `fabric-${name}-${releaseVersion}`)
    .filter(file => files.some(entry => entry.isFile() && entry.name === file));
  return [...core, ...platforms];
}

async function bootstrap(host: string, directory: string | undefined, signal: AbortSignal) {
  directory ??= process.env.FABRIC_RELEASE_DIR;
  if (!directory && !installed && await exists(join(checkoutRoot, "release"))) directory = join(checkoutRoot, "release");
  if (directory) return sendRelease(host, resolve(directory), signal);
  if (!previewCommit) throw new UsageError(`Fabric is missing on ${host}. Use fabric add ${host} --release DIR with the packed tarballs.`);
  await using staging = await mkdtempDisposable(join(fabricHome(), ".peer-setup-"));
  const { downloadSignedPreview } = await import("./preview-release.ts");
  const release = await downloadSignedPreview(previewCommit, staging.path, signal);
  await sendRelease(host, release, signal);
}

async function sendRelease(host: string, release: string, signal: AbortSignal) {
  const files = await releaseArchives(release);
  const pack = spawn("tar", ["-cf", "-", "-C", packageRoot, "install.sh", "-C", release, ...files], { signal, stdio: ["ignore", "pipe", "inherit"] });
  const packed = exited(pack);
  const command = 'set -eu; umask 077; d=$(mktemp -d); trap \'rm -rf -- "$d"\' EXIT; trap \'exit 1\' HUP INT TERM; ' +
    'tar -xf - -C "$d"; FABRIC_TRANSIENT_RELEASE=1 sh "$d/install.sh" --release "$d"';
  const installed = ssh(host, command, signal, pack.stdout).finally(() => { pack.kill(); });
  const [sent, done] = await Promise.all([packed, installed]);
  if (sent !== 0 || done !== 0) throw new Error(`Fabric installation on ${host} failed. Check the installer output.`);
}

export async function addHost(host: string, name: string | undefined, release: string | undefined, signal: AbortSignal, expected: string | undefined, deps = {
  ssh, bootstrap, checkRemoteIdentity, pairViaSsh, async checkSeed() {
    const active = await running(fabricHome());
    if (!active || active.self.id !== active.enrollment.seed.id) {
      throw new UsageError("Run fabric add HOST on the machine that started the fabric. Use fabric init there first.");
    }
    return active.self.id;
  },
  async confirm(seed: string, peer: string) {
    const authority = await savedAuthority();
    if (authority.self.id !== seed || !authority.accepted.some(member => member.id === peer)) {
      throw new Error("The seed has no current enrollment for the verified peer. Check fabric status before retrying.");
    }
  },
  async invite(peer: string, seed: string) {
    // A second redemption by the same key would replace the member's current credential and scopes.
    const authority = await savedAuthority();
    if (authority.self.id !== seed) throw new Error("The seed changed during pairing. Check fabric status before retrying.");
    if (authority.accepted.some(member => member.id === peer)) {
      throw new Error(`The seed already enrolled ${peer}, but the peer has no matching membership. Check FABRIC_HOME on the peer and restore its saved enrollment before retrying.`);
    }
    return localControl(fabricHome(), "POST", "/invite", membershipWire.invite, { scopes: ["guest-jobs"] });
  },
}) {
  if (!/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(host)) {
    throw new UsageError("Use an SSH host alias, hostname or user@hostname.");
  }
  if (name !== undefined) {
    try { membershipName(name); }
    catch { throw new UsageError("--name needs a provider name of up to 64 letters, digits, dots, underscores or dashes, starting with a letter or digit."); }
  }
  signal.throwIfAborted();
  const seed = await deps.checkSeed();
  if (expected && membershipProviderId(expected) === seed) throw new UsageError("This is the seed provider. Choose the other machine from fabric discover.");
  const state = await deps.ssh(host, probe, signal);
  if (state === 42) {
    if (expected) await deps.checkRemoteIdentity(host, expected, seed, signal);
    await deps.bootstrap(host, release, signal);
  }
  else if (state === 255) throw new Error(`SSH to ${host} failed. Verify the host key and noninteractive login for this account, or use fabric add --invite-file FILE.`);
  else if (state !== 0) throw new Error(`Could not reach a compatible Fabric CLI on ${host} (exit ${state}). Check fabric help add on the peer.`);
  signal.throwIfAborted();
  const member = await deps.pairViaSsh(host, name, seed, expected, peer => deps.invite(peer, seed), signal);
  await deps.confirm(seed, member);
  return member;
}

export function pairedCapacity(view?: ProviderView) {
  if (view?.state !== "ready" || Math.abs(Date.now() - view.offer.at) > 60_000) {
    return "Capacity unavailable. Run fabric status to check the provider.";
  }
  const { capabilities, offer } = view;
  const lines = [`${capabilities.name} · ${capabilities.architecture} · ${offer.freeSlots}/${capabilities.limits.capacitySlots} slots free`];
  for (const [label, backend, network] of [["Portable", "wasm", "isolated"], ["Native", "native-vm", "isolated"],
    ["Native with direct network", "native-vm", "direct"]] as const) {
    const fit = evaluateGuest({ backend, network }, view, false);
    lines.push(`${label} · ${fit.verdict}${fit.why ? " · " + fit.why : ""}`);
  }
  return lines.join("\n");
}

async function showPairedCapacity(id: string) {
  const discovery = await discoverMembership().catch(() => undefined);
  const view = discovery?.registry.list().find(view => (view.state === "ready" ? view.capabilities.id : view.id) === id);
  console.log(pairedCapacity(view));
}

export async function inputInvite(path: string, signal: AbortSignal) {
  if (path !== "-") {
    await using file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const info = await file.stat();
    if (!info.isFile() || info.mode & 0o077) throw new UsageError("An invite must be an owner-only regular file.");
    const bytes = Buffer.alloc(membershipBodyLimit + 1);
    let size = 0;
    while (size < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, size, bytes.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > membershipBodyLimit) throw new UsageError("Invite exceeds the membership size limit.");
    return membershipWire.invite(bytes.subarray(0, size));
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of addAbortSignal(signal, process.stdin)) {
    const buffer = Buffer.from(chunk);
    if ((bytes += buffer.length) > membershipBodyLimit) throw new UsageError("Invite exceeds the membership size limit.");
    chunks.push(buffer);
  }
  return membershipWire.invite(Buffer.concat(chunks));
}

export async function receivePairing(seed: string, nonce: string, expected: string | undefined, args: string[], signal: AbortSignal,
  deps = { home: fabricHome(), layout: serviceLayout(), running, setupProvider, inputInvite, print: console.log, checkFreshService }) {
  const { home, layout } = deps;
  signal.throwIfAborted();
  if (await exists(join(home, savedState.authority.file))) throw new Error("This machine owns another fabric. Use a fresh machine for pairing.");
  const active = await deps.running(home);
  const enrolled = active?.enrollment ?? (await exists(join(home, savedState.enrollment.file))
    ? membershipWire.enrollment(await privateRead(join(home, savedState.enrollment.file))) : undefined);
  if ((expected || enrolled) && !await exists(join(home, "identity.pem"))) {
    throw new Error("The Fabric identity is missing from this SSH account's Fabric home. Check the account and FABRIC_HOME.");
  }
  if (!enrolled) {
    await checkServicePaths(layout);
    await deps.checkFreshService?.(layout);
  }
  const identity = await providerIdentity(home);
  const { id } = identity;
  if ((expected !== undefined && expected !== id) || seed === id) throw new Error("The SSH account does not own the selected peer identity.");
  if (enrolled) {
    if (enrolled.seed.id !== seed || enrolled.access.id !== id) throw new Error("This provider already belongs to another fabric. Inspect its enrollment with fabric status.");
    const started = !active && await deps.setupProvider("join", args, undefined, signal);
    deps.print(pairingProof("MEMBER", nonce, seed, identity));
    if (started) deps.print(started);
    return;
  }
  deps.print(pairingProof("READY", nonce, seed, identity));
  const invite = await deps.inputInvite("-", signal);
  if (invite.seed.id !== seed) throw new Error("The invitation came from a different seed.");
  deps.print(await deps.setupProvider("join", args, invite, signal));
}

const providerOptions = { name: { type: "string" }, listen: { type: "string" } } as const;

function providerFlags({ name, listen }: { name?: string; listen?: string }) {
  return [...(name === undefined ? [] : ["--name", name]), ...(listen === undefined ? [] : ["--listen", listen])];
}

export async function setupCommand(command: string, args: string[], signal: AbortSignal,
  browse: () => Promise<readonly ProviderAddress[]> = browseAvailable): Promise<number> {
  if (command === "init") {
    const { values } = parseArgs({ args, options: providerOptions });
    console.log(await setupProvider("up", providerFlags(values), undefined, signal));
    return 0;
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...providerOptions, release: { type: "string" }, "invite-file": { type: "string" },
    available: { type: "boolean" }, nearby: { type: "string" }, user: { type: "string" },
    "receive-from": { type: "string" }, challenge: { type: "string" }, "expect-id": { type: "string" },
  } });
  const invite = values["invite-file"];
  const providerArgs = providerFlags(values);
  if (values.release === "") throw new UsageError("--release needs a directory.");
  if (values.available) {
    if (args.length !== 1) throw new UsageError("Use fabric add --available on the fresh machine.");
    await availableForPairing(signal);
  } else if (values["receive-from"] !== undefined) {
    if (values.nearby !== undefined || values.user !== undefined || invite !== undefined || values.release !== undefined || positionals.length) throw new UsageError("Unexpected pairing arguments.");
    const seed = membershipProviderId(values["receive-from"]);
    const expected = values["expect-id"] === undefined ? undefined : membershipProviderId(values["expect-id"]);
    parseServiceInstall(["join", ...providerArgs]);
    if (!values.challenge || !/^[a-f0-9]{64}$/.test(values.challenge)) throw new UsageError("Missing or invalid pairing challenge.");
    await receivePairing(seed, values.challenge, expected, providerArgs, signal);
  } else if (values.challenge !== undefined || values["expect-id"] !== undefined) throw new UsageError("--expect-id requires a pairing session.");
  else if (values.nearby !== undefined) {
    if (invite !== undefined || positionals.length || values.listen !== undefined) throw new UsageError("Use fabric add --nearby PROVIDER_ID [--user USER] [--name NAME] [--release DIR].");
    let expected;
    try { expected = membershipProviderId(values.nearby); }
    catch { throw new UsageError("Pass the full SHA256: provider ID shown by fabric add --available to --nearby."); }
    const host = nearbyHost(expected, values.user, await browse());
    const id = await addHost(host, values.name, values.release, signal, expected);
    console.log(`Paired ${id}.`);
    await showPairedCapacity(id);
  } else if (values.user !== undefined) throw new UsageError("--user selects the SSH account for --nearby.");
  else if (invite !== undefined && invite && !positionals.length && values.release === undefined) {
    console.log(await setupProvider("join", providerArgs, await inputInvite(invite, signal), signal));
  } else if (invite === undefined && positionals.length === 1 && values.listen === undefined) {
    const id = await addHost(positionals[0]!, values.name, values.release, signal, undefined);
    console.log(`Added ${positionals[0]}.`);
    await showPairedCapacity(id);
  } else throw new UsageError("Use fabric add HOST [--name NAME] [--release DIR], or fabric add --invite-file FILE [--name NAME] [--listen IPv4:PORT].");
  return 0;
}
