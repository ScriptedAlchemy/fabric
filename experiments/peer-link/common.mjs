import { execFileSync } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { createRequire } from "node:module";
import { hostname } from "node:os";
import { membershipProviderId } from "@fabric/contract/membership";
import { membershipReply, pinnedRequest } from "@fabric/contract/membership-tls";

export const mib = 1024 * 1024;
export const floorMiB = 20 * 1024;
export const op = { read: 1, echo: 2, close: 3, truncate: 4 };
export const timingFields = ["postUs", "exchangeUs", "remoteServiceUs", "remoteReadUs", "verifyUs", "completionUs",
  "copyUs", "requesterWakes", "spinHit", "remoteVerifyUs", "takenAtNs"];

export function engine() {
  const require = createRequire(import.meta.url);
  return require(process.env.PEER_LINK_ADDON ?? "../../build/peer-link/fabric-peer-link.node");
}

export async function config(path) {
  const settings = JSON.parse(await readFile(path, "utf8"));
  settings.peer.id = membershipProviderId(settings.peer.id);
  return settings;
}

export function cable(settings, port) {
  return { url: `https://${settings.local}:${port}`, prefix: settings.prefix, mbps: settings.mbps, roce: settings.device };
}

export function localLink(settings) {
  const { local: address, prefix, mbps, device: roce } = settings;
  return { address, prefix, mbps, roce };
}

export async function request(peer, key, path, body) {
  const response = await pinnedRequest(peer, path, { signal: new AbortController().signal, method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, key);
  return membershipReply(response, bytes => JSON.parse(Buffer.from(bytes).toString()), 16 * 1024);
}

export async function resources(directory) {
  const [mem, disk, load] = await Promise.all([readFile("/proc/meminfo", "utf8"), statfs(directory),
    readFile("/proc/loadavg", "utf8")]);
  const availableMiB = Number(/^MemAvailable:\s+(\d+)/m.exec(mem)?.[1]) / 1024;
  const freeGiB = disk.bavail * disk.bsize / 1024 ** 3;
  if (!(availableMiB >= floorMiB && freeGiB >= 50)) {
    throw new Error(`Host resource floor failed on ${hostname()}. ${availableMiB} MiB RAM and ${freeGiB} GiB disk are available.`);
  }
  return { host: hostname(), load: load.split(" ").slice(0, 3).map(Number), availableMiB, freeGiB };
}

export function requirePageSize() {
  const size = Number(execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8" }));
  if (size !== 4096) throw new Error(`Page size on ${hostname()} is ${size}`);
}

export async function schedstat(tid, pid = "self") {
  try {
    const task = `/proc/${pid}/task/${tid}`;
    const [sched, status] = await Promise.all([readFile(`${task}/schedstat`, "utf8"), readFile(`${task}/status`, "utf8")]);
    const [runtimeNs, runnableWaitNs, slices] = sched.trim().split(/\s+/).map(Number);
    const voluntarySwitches = Number(/^voluntary_ctxt_switches:\s+(\d+)/m.exec(status)?.[1]);
    const involuntarySwitches = Number(/^nonvoluntary_ctxt_switches:\s+(\d+)/m.exec(status)?.[1]);
    return { tid, runtimeNs, runnableWaitNs, slices, voluntarySwitches, involuntarySwitches };
  } catch (error) {
    return { tid, unavailable: error.code };
  }
}

export async function snapshot(directory, link) {
  const native = link?.stats();
  const observedNs = Number(process.hrtime.bigint());
  const [host, main, progress] = await Promise.all([resources(directory), schedstat(process.pid),
    native?.tid ? schedstat(native.tid) : undefined]);
  return { ...host, observedNs, main, progress, native };
}

export function distribution(samples) {
  const ordered = [...samples].sort((a, b) => a - b);
  const percentile = rank => ordered[Math.ceil(ordered.length * rank) - 1];
  return { median: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
}
