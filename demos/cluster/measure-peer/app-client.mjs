#!/usr/bin/env node
// Runs inside an enrolled Fabric guest or on a host with the checkout's deps.
// It connects to a provider running measure-peer-app-host.mjs over the real
// provider selection path and records application-call latency and wake counts.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { peerOperation } from "@fabric/contract/peer";
import { hostLinks } from "@fabric/contract/transports";
import { rootRdmaHelper, probeTransports } from "@fabric/guest/rdma";
import { PeerSessions } from "@fabric/peer";
import { loadPeerEngine } from "@fabric/peer/native";
import { providerIdentity } from "@fabric/provider/provider-identity";

const { values } = parseArgs({
  options: {
    home: { type: "string", required: true },
    target: { type: "string", required: true },
    local: { type: "string", required: true },
    addon: { type: "string", required: true },
    calls: { type: "string", default: "500" },
    warmup: { type: "string", default: "100" },
    "slow-calls": { type: "string", default: "100" },
    "slow-ms": { type: "string", default: "20" },
    "floor-mib": { type: "string", default: "20480" },
    "run-id": { type: "string", required: true },
    out: { type: "string" },
  },
});
const target = JSON.parse(values.target);
const calls = Number(values.calls), warmup = Number(values.warmup), slowCalls = Number(values["slow-calls"]), slowMs = Number(values["slow-ms"]), floorMiB = Number(values["floor-mib"]);
for (const [name, value] of Object.entries({ calls, warmup, slowCalls, slowMs, floorMiB })) if (!Number.isSafeInteger(value) || value < 0) throw new Error(`bad ${name}`);

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}
function summarize(samples) {
  return { count: samples.length, p50Ns: percentile(samples, .5), p95Ns: percentile(samples, .95), p99Ns: percentile(samples, .99), minNs: Math.min(...samples), maxNs: Math.max(...samples), meanNs: samples.reduce((a, b) => a + b, 0) / samples.length };
}
function availableMiB() {
  try { const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync("/proc/meminfo", "utf8")); return m ? Math.floor(Number(m[1]) / 1024) : undefined; } catch { return undefined; }
}

const key = await providerIdentity(values.home);
const rawEngine = loadPeerEngine(values.addon);
const nodeAssetBase = pathToFileURL(`${resolve(dirname(values.addon), "../..")}/`);
const helper = await rootRdmaHelper(nodeAssetBase);
const engineModule = typeof rawEngine.laneBytes === "number" ? rawEngine : { laneBytes: 35913728, start: (...args) => rawEngine.start(...args) };
const localLinks = (helper?.interfaces ?? hostLinks()).filter(link => link.address === values.local);
const sessions = new PeerSessions({
  key,
  localLinks,
  admit: async () => false,
  ...(helper ? { probe: probeTransports(helper, floorMiB) } : {}),
  ...(typeof rawEngine.laneBytes === "number"
    ? { native: { engine: engineModule, memory: { floorMiB, sample: () => ({ at: performance.now(), availableMiB: availableMiB() }) } } }
    : { native: rawEngine }),
});
try {
  const session = await sessions.connect(target, AbortSignal.timeout(20_000));
  const transport = session.native ? "rocev2" : "tls";
  if (transport !== "rocev2") throw new Error(`Expected RoCEv2, got ${transport}: ${session.fallback ?? ""}`);
  const stream = session.frames.newStream();
  async function invoke(verb, input) {
    const request = Buffer.from(JSON.stringify({ schema: 1, id: randomUUID(), operation: "invoke", name: "latency", verb, input }));
    const started = process.hrtime.bigint();
    const reply = await session.command(peerOperation.application, stream, request, AbortSignal.timeout(30_000));
    const ended = process.hrtime.bigint();
    const document = JSON.parse(reply.toString("utf8"));
    if (!document.ok) throw new Error(document.error?.message ?? "application call failed");
    return Number(ended - started);
  }
  for (let i = 0; i < warmup; i++) await invoke("hot", { sequence: i });
  const hotCpu = process.cpuUsage(); const hotStatsBefore = session.native.stats(); const hot = [];
  for (let i = 0; i < calls; i++) hot.push(await invoke("hot", { sequence: i }));
  const hotCpuAfter = process.cpuUsage(hotCpu); const hotStatsAfter = session.native.stats();
  const slowCpu = process.cpuUsage(); const slowStatsBefore = session.native.stats(); const slow = [];
  for (let i = 0; i < slowCalls; i++) slow.push(await invoke("slow", { ms: slowMs, sequence: i }));
  const slowCpuAfter = process.cpuUsage(slowCpu); const slowStatsAfter = session.native.stats();
  const addonBytes = readFileSync(values.addon);
  const record = {
    kind: "peer-app-latency", runId: values["run-id"], at: new Date().toISOString(), local: values.local, target,
    addon: values.addon, addonSha256: createHash("sha256").update(addonBytes).digest("hex"),
    abi: typeof rawEngine.laneBytes === "number" ? "main-admitted-bytes" : "d743b9ca-four-args", laneBytes: rawEngine.laneBytes ?? null,
    transport, fallback: session.fallback ?? null, slowMs,
    hot: { latency: summarize(hot), samples: hot, cpuMicros: hotCpuAfter, engine: { wakesDelta: hotStatsAfter.wakes - hotStatsBefore.wakes, directWakesDelta: hotStatsAfter.directWakes - hotStatsBefore.directWakes, replyTimeNs: hotStatsAfter.replyTimeNs ?? null, commandGapNs: hotStatsAfter.commandGapNs ?? null, before: hotStatsBefore, after: hotStatsAfter } },
    slow: { latency: summarize(slow), samples: slow, cpuMicros: slowCpuAfter, engine: { wakesDelta: slowStatsAfter.wakes - slowStatsBefore.wakes, directWakesDelta: slowStatsAfter.directWakes - slowStatsBefore.directWakes, replyTimeNs: slowStatsAfter.replyTimeNs ?? null, commandGapNs: slowStatsAfter.commandGapNs ?? null, before: slowStatsBefore, after: slowStatsAfter } },
  };
  const json = JSON.stringify(record, null, 2);
  if (values.out) await writeFile(values.out, `${json}\n`, { mode: 0o600 }); else console.log(json);
  sessions.close(); process.exit(0);
} catch (error) { console.error(error); sessions.close(); process.exit(1); }
