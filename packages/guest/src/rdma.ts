import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { hostLinks, tcpRoundTrip } from "@fabric/contract/transports";
import type { RoceProbe } from "@fabric/contract/membership";
import type { LinkInterface, TransportProbe } from "@fabric/contract/transports";
import { resolveNative } from "./native.ts";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);

export type ChannelMemory = (bytes: number) => { fd: number; bytes: ArrayBuffer };

export type RdmaInterface = LinkInterface & { readonly roce: string };
type RdmaHelper = { path: string; interfaces: readonly RdmaInterface[]; allocate?: ChannelMemory | undefined };

export async function detectRdma(base: URL, signal?: AbortSignal): Promise<{ helper: RdmaHelper; reason?: never } | { helper?: never; reason: string }> {
  if (process.platform !== "linux" || process.arch !== "arm64") return { reason: "This platform has no RoCEv2 helper" };
  const found = await resolveNative("fabric-rdma", { base, signal }).catch(error => {
    signal?.throwIfAborted();
    return { path: undefined, reason: `The RoCEv2 helper could not be loaded. ${error instanceof Error ? error.message : String(error)}` };
  });
  if (found.path === undefined) return { reason: found.reason };
  try {
    const { stdout } = await execute(found.path, ["devices"], { ...(signal && { signal }), timeout: 2_000 });
    const active = new Map<string, string>();
    for (const line of stdout.trim().split("\n")) {
      const match = /^(\d+\.\d+\.\d+\.\d+) ([A-Za-z0-9_.-]{1,63})$/.exec(line);
      if (match?.[1] && match[2] && !active.has(match[1])) active.set(match[1], match[2]);
    }
    const interfaces = hostLinks().flatMap(link => {
      const roce = active.get(link.address);
      return roce ? [{ ...link, roce }] : [];
    });
    if (interfaces.length) {
      const memory = await resolveNative("fabric-rdma-memory", { base, signal });
      let allocate: ChannelMemory | undefined;
      if (memory.path) {
        try { allocate = require(memory.path); }
        catch {}
      }
      return { helper: { path: found.path, interfaces, allocate } };
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && Reflect.get(error, "code") !== 75) return { reason: `The RoCEv2 helper could not run. ${error.message}` };
  }
  return { reason: "No active IPv4 RoCEv2 port is usable by the helper" };
}

export async function rootRdmaHelper(base: URL, signal?: AbortSignal) {
  return (await detectRdma(base, signal)).helper;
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

export async function listenRdmaProbes(helper: RdmaHelper, floorMiB: number, lifetime: AbortSignal) {
  const probes = new Map<string, RoceProbe>();
  await Promise.all(helper.interfaces.map(async link => {
    const token = randomBytes(32).toString("hex");
    const control = new AbortController();
    const signal = AbortSignal.any([lifetime, control.signal]);
    const child = startRootRdma(helper.path, ["probe-listen", link.address, String(floorMiB)], token, signal);
    const timeout = setTimeout(() => control.abort(), 2_000);
    try {
      const first = await child.lines.next();
      const port = Number(/^READY ([0-9]+)$/.exec(first.value ?? "")?.[1]);
      if (port >= 1 && port <= 65535) {
        probes.set(link.address, { port, token });
        void child.completion.then(() => probes.delete(link.address));
      } else {
        child.stop();
        await child.completion;
      }
    } finally {
      clearTimeout(timeout);
    }
  }));
  return probes;
}

export function probeTransports(helper: RdmaHelper | undefined, floorMiB: number): TransportProbe {
  return async (candidate, signal) => {
    if (candidate.kind === "tcp") return tcpRoundTrip(candidate, signal);
    const { probe, local, remote } = candidate;
    if (!helper || !probe || signal.aborted) return;
    const child = startRootRdma(helper.path, ["probe-connect", local, remote, String(probe.port), String(floorMiB)], probe.token, signal);
    try {
      const first = await child.lines.next();
      const result = await child.completion;
      const ns = /^OK ([0-9]+)$/.exec(first.value ?? "")?.[1];
      if (result.code === 0 && ns) return Number(ns) / 1e6;
    } finally {
      child.stop();
      await child.completion;
    }
  };
}
