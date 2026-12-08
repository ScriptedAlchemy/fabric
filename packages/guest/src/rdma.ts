import { execFile, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { maxRootRdmaLinks } from "@fabric/contract";
import type { RootRdmaLink } from "@fabric/contract";
import { interfaceSpeedMbps } from "@fabric/contract/membership-tls";
import { resolveNative } from "./native.ts";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);

export type ChannelMemory = (bytes: number) => { fd: number; bytes: ArrayBuffer };

export interface RdmaInterface {
  address: string;
  netmask: string;
  mbps: number;
}

export async function rootRdmaHelper(base: URL, signal?: AbortSignal) {
  if (process.platform !== "linux" || process.arch !== "arm64") return;
  try {
    const { path } = await resolveNative("fabric-rdma", { base, signal });
    if (!path) return;
    const { stdout } = await execute(path, ["links"], { ...(signal && { signal }), timeout: 2_000 });
    const active = new Set(stdout.trim().split("\n"));
    const interfaces = Object.entries(networkInterfaces()).flatMap(([name, entries]) => (entries ?? [])
      .filter(entry => entry.family === "IPv4" && !entry.internal && active.has(entry.address))
      .map(({ address, netmask }) => ({ address, netmask, mbps: interfaceSpeedMbps(name) ?? 0 })))
      .sort((a, b) => b.mbps - a.mbps || a.address.localeCompare(b.address)).slice(0, 32);
    if (interfaces.length) {
      const memory = await resolveNative("fabric-rdma-memory", { base, signal });
      let allocate: ChannelMemory | undefined;
      if (memory.path) {
        try { allocate = require(memory.path); }
        catch {}
      }
      return { path, interfaces, allocate };
    }
  } catch {
    signal?.throwIfAborted();
  }
}

function ipv4Number(address: string) {
  return address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
}

export function sharesRdmaSubnet(local: RdmaInterface, peer: string) {
  const mask = ipv4Number(local.netmask);
  return local.address !== peer && mask !== 0 && (ipv4Number(local.address) & mask) === (ipv4Number(peer) & mask);
}

export function selectRootRdmaLinks(interfaces: readonly RdmaInterface[], addresses: readonly string[]) {
  const links: RootRdmaLink[] = [];
  for (const local of interfaces) {
    const peer = addresses.find(address => !links.some(link => link.receiver === address) && sharesRdmaSubnet(local, address));
    if (peer === undefined) continue;
    links.push({ sender: local.address, receiver: peer });
    if (links.length === maxRootRdmaLinks) break;
  }
  return links;
}

export function spawnRdmaHelper(path: string, args: readonly string[], signal: AbortSignal, fd?: number) {
  signal.throwIfAborted();
  const child = spawn(path, args, {
    stdio: fd === undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", fd],
    signal, killSignal: "SIGKILL",
  });
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout || !stderr) throw new Error("RoCEv2 helper requires piped stdio");
  let reason = "";
  stderr.setEncoding("utf8").on("data", chunk => { reason = (reason + chunk).slice(-1024).trim(); });
  child.on("error", error => { reason ||= error.message; });
  stdin.on("error", error => { reason ||= error.message; });
  const completion = new Promise<{ code: number | null; reason: string }>(resolve => {
    child.once("close", code => resolve({ code, reason }));
  });
  return { stdin, stdout, completion, get reason() { return reason; }, stop: () => child.kill("SIGKILL") };
}

export function startRootRdma(path: string, args: readonly string[], secret: string, signal: AbortSignal) {
  const { stdin, stdout, completion, stop } = spawnRdmaHelper(path, args, signal);
  stdin.end(`${secret}\n`);
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  return { lines, completion, stop };
}
