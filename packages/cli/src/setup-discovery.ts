import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, sign, verify, X509Certificate } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { announceProvider, browseProviders } from "@fabric/client/discovery-announcement";
import { membershipName, membershipProviderId, membershipWire } from "@fabric/contract/membership";
import type { Invite, ProviderAddress } from "@fabric/contract/membership";
import { certificateIdentity } from "@fabric/contract/membership-tls";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { savedState } from "@fabric/provider/saved-state";
import { localControl } from "./enrollment.ts";
import { serviceFile, serviceLayout } from "./service.ts";
import { UsageError } from "./usage.ts";

export const remotePath = 'PATH="$HOME/.local/bin:$PATH"; export PATH; ';
export const sshOptions = ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no", "--"];

export async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; return false; }
}

/** The child's exit status once its streams have closed, or its spawn error. */
export function exited(child: ChildProcess) {
  return new Promise<number | null>((res, rej) => { child.once("error", rej); child.once("close", res); });
}

export function lanAddress(ip: string) {
  return isIPv4(ip) && !/^(0|127|22[4-9]|2[3-5][0-9])\./.test(ip);
}

async function automaticListener() {
  return (await import("./membership.ts")).listenAddress("0.0.0.0:0");
}

// Match the provider's selected interfaces. Letting the OS route multicast independently
// can send discovery down a VPN even though the provider advertises its LAN address.
async function discoveryNetworks() {
  const active = await localControl(fabricHome(), "GET", "/", membershipWire.local).catch(() => undefined);
  if (active && lanAddress(new URL(active.origin).hostname)) {
    return [active.origin, ...(active.self.links ?? []).map(link => link.url)].map(url => new URL(url).hostname);
  }
  const { advertise, links } = await automaticListener();
  return [advertise, ...links.map(link => link.address)];
}

export async function browseNearby(networks = discoveryNetworks, browse = browseProviders) {
  const addresses = [...new Set((await networks()).filter(lanAddress))];
  if (!addresses.length) throw new UsageError("No IPv4 LAN interface is available for discovery. Connect to the same LAN or use fabric add HOST.");
  const replies = await Promise.allSettled(addresses.map(address => browse(address)));
  const found = new Map<string, ProviderAddress>();
  for (const reply of replies) {
    if (reply.status === "fulfilled") {
      for (const peer of reply.value) found.set(`${peer.id} ${peer.url}`, peer);
    }
  }
  if (!replies.some(reply => reply.status === "fulfilled")) {
    const failure = replies.find(reply => reply.status === "rejected");
    throw new Error("LAN discovery failed. Check multicast access or use fabric add HOST.", { cause: failure?.reason });
  }
  return [...found.values()];
}

export async function browseAvailable() {
  const { tailscale } = await import("./fleet-config.ts");
  const [lan, tail] = await Promise.allSettled([
    browseNearby(),
    tailscale().then(inventory => {
      if (!inventory) return [];
      const peers = new Set([...inventory.addresses.values()].filter((ip): ip is string => !!ip).slice(0, 256));
      return peers.size ? browseProviders(undefined, peers) : [];
    }),
  ]);
  const extra = tail.status === "fulfilled" ? tail.value : [];
  if (lan.status === "rejected") {
    if (extra.length) return extra;
    throw lan.reason;
  }
  const local = new Set(lan.value.map(peer => peer.id));
  return [...lan.value, ...extra.filter(peer => !local.has(peer.id))];
}

export function nearbyHost(id: string, user: string | undefined, found: readonly ProviderAddress[]) {
  const expected = membershipProviderId(id);
  if (user !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(user)) throw new UsageError("Use an SSH account name with --user.");
  const addresses = new Set(found.filter(peer => peer.id === expected).map(peer => new URL(peer.url).hostname).filter(lanAddress));
  if (addresses.size !== 1) throw new UsageError(addresses.size
    ? "Several LAN addresses advertise that ID. Choose a trusted SSH host with fabric add HOST."
    : "No nearby provider advertised that ID on an IPv4 LAN address. Keep fabric add --available running and retry fabric discover, or use fabric add HOST.");
  const [ip] = addresses;
  return user ? `${user}@${ip}` : ip!;
}

export async function availableForPairing(signal: AbortSignal, deps = {
  home: fabricHome(), layout: serviceLayout(), announce: announceProvider,
  address: async () => (await automaticListener()).advertise,
  print: console.log,
}) {
  const { home, layout } = deps;
  const paths = [join(home, savedState.authority.file), join(home, savedState.enrollment.file), layout.recordPath, serviceFile(layout)];
  if ((await Promise.all(paths.map(exists))).some(Boolean)) throw new UsageError("This machine already has Fabric enrollment or a service. Use fabric status. Pair a fresh machine with --available.");
  signal.throwIfAborted();
  const ip = await deps.address();
  if (!lanAddress(ip)) throw new UsageError("No IPv4 LAN interface is available for pairing.");
  const { id } = await providerIdentity(home);
  signal.throwIfAborted();
  const { close, multicast } = await deps.announce({ id, url: `https://${ip}` }, ip).catch(error => {
    throw new Error(`Cannot advertise on ${ip}. Check multicast access or use fabric add HOST on the seed.`, { cause: error });
  });
  try {
    signal.throwIfAborted();
    const command = multicast ? `fabric add --nearby ${id}` : `fabric add ${ip}`;
    deps.print(`Available at ${ip}\n${id}\nOn the seed run\n  ${command}\nPress Ctrl-C to stop advertising.`);
    while (!(await exists(paths[0]!)) && !(await exists(paths[1]!))) {
      await delay(250, undefined, { signal });
    }
  } finally { close(); }
}

function challenge() { return randomBytes(32).toString("hex"); }

function signingText(state: string, nonce: string, seed: string) {
  if (!/^[a-f0-9]{64}$/.test(nonce)) throw new UsageError("Invalid pairing challenge.");
  return `fabric-pair-v1 ${state} ${nonce} ${membershipProviderId(seed)}`;
}

export function pairingProof(state: "READY" | "MEMBER", nonce: string, seed: string, identity: { key: string; cert: string }) {
  const signature = sign("sha256", Buffer.from(signingText(state, nonce, seed)), identity.key);
  return `${state} ${new X509Certificate(identity.cert).raw.toString("base64")} ${signature.toString("base64")}`;
}

export function verifyPairing(line: string, nonce: string, seed: string, expected?: string) {
  const match = /^(READY|MEMBER) ([A-Za-z0-9+/=]+) ([A-Za-z0-9+/=]+)$/.exec(line);
  if (!match || line.length > 16384) throw new Error("The peer returned an invalid pairing response.");
  const state = match[1]!;
  const bytes = Buffer.from(match[2]!, "base64");
  const id = certificateIdentity(bytes);
  if ((expected && id !== expected) || id === seed || !verify("sha256", Buffer.from(signingText(state, nonce, seed)),
    new X509Certificate(bytes).publicKey, Buffer.from(match[3]!, "base64"))) {
    throw new Error("The peer did not prove ownership of the selected Fabric identity.");
  }
  return { id, state };
}

export async function checkRemoteIdentity(host: string, expected: string, seed: string, signal: AbortSignal) {
  const nonce = challenge();
  const text = signingText("READY", nonce, seed);
  const command = 'set -eu; file="${FABRIC_HOME:-$HOME/.fabric}/identity.pem"; ' +
    'cert=$(openssl x509 -in "$file" -outform DER | openssl base64 -A); ' +
    `sig=$(printf '%s' '${text}' | openssl dgst -sha256 -sign "$file" | openssl base64 -A); ` +
    'printf "READY %s %s\n" "$cert" "$sig"';
  const { stdout } = await promisify(execFile)("ssh", [...sshOptions, host, command], { signal, maxBuffer: 16384 });
  verifyPairing(stdout.trimEnd(), nonce, seed, expected);
}

export async function pairViaSsh(host: string, name: string | undefined, seed: string, expected: string | undefined,
  issue: (peer: string) => Promise<Invite>, signal: AbortSignal) {
  const nonce = challenge();
  const command = remotePath + `exec fabric add --receive-from ${membershipProviderId(seed)} --challenge ${nonce}` +
    (expected ? ` --expect-id ${membershipProviderId(expected)}` : "") + (name ? ` --name ${membershipName(name)}` : "");
  const child = spawn("ssh", [...sshOptions, host, command], { signal, stdio: ["pipe", "pipe", "inherit"] });
  const closed = exited(child);
  void closed.catch(() => {});
  child.stdin.on("error", () => {});
  let received: ReturnType<typeof verifyPairing> | undefined;
  let first = Buffer.alloc(0);
  try {
    for await (const data of child.stdout) {
      const chunk = Buffer.from(data);
      if (received) { process.stdout.write(chunk); continue; }
      const newline = chunk.indexOf(10);
      if (first.length + (newline < 0 ? chunk.length : newline) > 16384) throw new Error("The peer returned an invalid pairing response.");
      first = Buffer.concat([first, newline < 0 ? chunk : chunk.subarray(0, newline)]);
      if (newline === -1) continue;
      received = verifyPairing(first.toString(), nonce, seed, expected);
      if (received.state === "READY") {
        signal.throwIfAborted();
        const invite = await issue(received.id);
        if (invite.seed.id !== seed) throw new Error("The local fabric changed during pairing.");
        const bytes = Buffer.from(JSON.stringify({ schema: 1, ...invite }));
        try { await pipeline(Readable.from([bytes]), child.stdin, { signal }); }
        finally { bytes.fill(0); }
      } else child.stdin.end();
      if (chunk.length > newline + 1) process.stdout.write(chunk.subarray(newline + 1));
    }
    const code = await closed;
    if (code !== 0 || !received) throw new Error(`Enrollment on ${host} was not confirmed (SSH exit ${code}). Check fabric status and the peer's service logs.`);
    return received.id;
  } finally {
    child.stdin.destroy();
    child.kill();
    await closed.catch(() => {});
  }
}
