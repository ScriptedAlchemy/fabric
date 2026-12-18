import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseProviderId } from "@fabric/contract";
import { verifyArchiveInput, verifyArchiveMount } from "./archive.mjs";
import { expectedBytes, verifyArchivePreparation, verifySample, verifyTopology } from "./measure.mjs";
import { MiB } from "./plan.mjs";

const milliseconds = ({ user, system }) => (user + system) / 1000;
const rounded = value => Number(value.toFixed(3));

function range(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  return { median: rounded((sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2),
    min: rounded(sorted[0]), max: rounded(sorted.at(-1)) };
}

function summarizeRuns(runs, topology, { split = false, threeHosts = false, separateRounds } = {}) {
  const groups = new Map();
  const streamHashes = new Map();
  let successfulRemoteProducers = 0;
  let failedSamples = 0;
  for (const run of runs) {
    const link = threeHosts ? "compute-lan" : run.label;
    const key = JSON.stringify([link, run.kind, run.producers, run.bytes, run.block]);
    assert.ok(run.mode === "relay" || run.mode === "digest");
    assert.ok(Number.isInteger(run.round) && run.round >= 0);
    assert.ok(Number.isFinite(run.ms) && run.ms > 0);
    const trial = threeHosts ? separateRounds.get(link + "/" + run.round) : undefined;
    if (threeHosts) assert.ok(trial, "Missing guest evidence for trial");
    let hashes;
    if (run.kind === "archive") {
      const shards = split ? run.archive : [run.archive, run.archive];
      assert.equal(shards.length, 2);
      if (split) assert.notEqual(shards[0].source, shards[1].source);
      if (threeHosts) {
        assert.deepEqual(shards, trial.archive, "Archive sample differs from guest preparation");
        assert.deepEqual([run.producers, run.bytes, run.block], [1, 0, 0], "Invalid archive trial");
      }
      hashes = shards.map(shard => shard.output);
      assert.equal(run.payloadBytes, shards[0].bytes);
    } else {
      assert.equal(run.kind, "stream");
      assert.ok([1, 8, 32].includes(run.producers) && run.bytes > 0 && run.bytes <= 512 * MiB);
      const size = run.producers + "/" + run.bytes;
      if (!streamHashes.has(size)) streamHashes.set(size, expectedBytes(run.producers, run.bytes, "relay-check"));
      hashes = streamHashes.get(size);
      const payloadBytes = Array.from({ length: run.producers }, (_, i) => run.bytes + Buffer.byteLength("relay-check:" + (i + 1) + "\n"))
        .reduce((total, bytes) => total + bytes, 0);
      assert.equal(run.payloadBytes, payloadBytes);
    }
    try {
      assert.equal(run.failure, undefined);
      verifySample(run.result, { hashes, origin: "origin", peer: "peer", producers: run.producers, members: trial?.receiptMembers });
      successfulRemoteProducers += run.producers;
    } catch {
      failedSamples++;
    }
    if (!groups.has(key)) groups.set(key, new Map());
    const rounds = groups.get(key);
    if (!rounds.has(run.round)) rounds.set(run.round, []);
    rounds.get(run.round).push(run);
  }

  const summary = [];
  for (const [key, rounds] of groups) {
    const [link, kind, producers, bytes, block] = JSON.parse(key);
    const pairs = [...rounds].sort(([a], [b]) => a - b).map(([round, samples], index) => {
      assert.equal(round, index, "Missing trial round");
      assert.deepEqual(samples.map(run => run.mode), round % 2 ? ["digest", "relay"] : ["relay", "digest"], "Missing or out-of-order trial");
      return Object.fromEntries(samples.map(run => [run.mode, run]));
    });
    assert.ok(pairs.length >= 5, "A recorded case requires five paired rounds");
    if (failedSamples) continue;
    const collect = fn => range(pairs.map(fn));
    const leg = (run, host, counter) => {
      const iface = threeHosts ? topology[host].interfaces[0] : topology[link].interface;
      const before = run.before[host].interfaces[iface][counter];
      const after = run.after[host].interfaces[iface][counter];
      assert.ok(Number.isFinite(after - before) && after >= before, "Invalid interface counter delta");
      return (after - before) / MiB;
    };
    const origin = threeHosts ? "origin" : "local";
    summary.push({ link, kind, producers, bytes, block, pairs: pairs.length,
      ...(kind === "stream" && { relayedMiBPerSecond: collect(({ relay }) => relay.payloadBytes / MiB / (relay.ms / 1000)) }),
      relayCommandMs: collect(({ relay }) => relay.ms),
      digestCommandMs: collect(({ digest }) => digest.ms),
      relayCallerCpuMs: collect(({ relay }) => milliseconds(relay.cpuUs)),
      digestCallerCpuMs: collect(({ digest }) => milliseconds(digest.cpuUs)),
      relayCallerMainThreadPctOneCore: collect(({ relay }) => milliseconds(relay.callerThreadUs) / relay.ms * 100),
      pairedExcessPctOfRelayCommand: collect(({ relay, digest }) => (relay.ms - digest.ms) / relay.ms * 100),
      relayOriginLinkRxMiB: collect(({ relay }) => leg(relay, origin, "rx_bytes")),
      relayPeerLinkTxMiB: collect(({ relay }) => leg(relay, "peer", "tx_bytes")),
      digestPeerLinkTxMiB: collect(({ digest }) => leg(digest, "peer", "tx_bytes")),
      ...(threeHosts && {
        relayCallerLinkRxMiB: collect(({ relay }) => leg(relay, "caller", "rx_bytes")),
        relayCallerLinkTxMiB: collect(({ relay }) => leg(relay, "caller", "tx_bytes")),
      }),
    });
  }
  return { summary, failedSamples, successfulRemoteProducers };
}

export function summarizeRecord(record) {
  const bulk = summarizeRuns(record.runs.filter(run => run.kind === "stream"), record.topologies);
  const identical = summarizeRuns(record.runs.filter(run => run.kind === "archive"), record.topologies);
  const split = summarizeRuns(record.distinctArchiveShards.runs, record.topologies, { split: true });
  const separate = record.separateCaller;
  const separateRounds = new Map();
  if (separate?.runs.length) {
    assert.equal(separate.setup.streamPath, "provider-tls", "Expected the provider TLS stream path");
    const payloads = new Map();
    for (const run of separate.runs) {
      if (run.mode !== "relay") continue;
      const active = "compute-lan/" + run.round;
      payloads.set(active, (payloads.get(active) ?? 0) + run.payloadBytes);
    }
    const archiveRounds = new Set(separate.runs.filter(run => run.kind === "archive").map(run => "compute-lan/" + run.round));
    const archiveInput = separate.setup.archiveInput;
    if (archiveRounds.size || archiveInput) verifyArchiveInput(archiveInput, separate.topology, archiveInput?.name);
    assert.equal(separate.sessions.length, separate.receipts.length);
    const receipts = new Map(separate.receipts.map(receipt => [receipt.active, receipt]));
    assert.equal(receipts.size, separate.receipts.length, "Repeated Span receipt");
    for (const { active, startup } of separate.sessions) {
      const receipt = receipts.get(active);
      assert.ok(receipt, "Missing Span receipt");
      const { report } = receipt;
      const ids = report.members.map(member => member.provider.id);
      assert.ok(ids.every(id => parseProviderId(id).ok), "Span members need valid provider IDs");
      assert.equal(new Set(ids).size, ids.length, "Span members need distinct provider IDs");
      const minStdout = payloads.get(active);
      assert.ok(Number.isSafeInteger(minStdout) && minStdout > 0, "Missing measured payload for Span session");
      verifyTopology(separate.topology, startup, report, { minStdout });
      assert.equal(report.error, undefined);
      assert.equal(report.cleanup, undefined);
      if (archiveInput) verifyArchiveMount(archiveInput, report);
      for (const member of report.members) {
        assert.equal(member.backend?.hypervisor, "kvm");
        assert.equal(member.backend.nativeLinuxImage, separate.setup.hashes["manifest.json"]);
        assert.equal(member.onlineCpus, separate.setup.cpus);
      }
      let archive;
      if (archiveRounds.has(active)) {
        assert.ok(receipt.archivePreparation, "Missing archive preparation for trial");
        archive = verifyArchivePreparation(receipt.archivePreparation, separate.topology.archiveSha256, report.members);
      }
      separateRounds.set(active, { receiptMembers: report.members, archive });
    }
    for (const run of separate.runs) {
      for (const hosts of [run.before, run.after]) {
        verifyTopology(separate.topology, hosts);
        assert.ok(Number(hosts.caller.load.split(" ")[0]) <= 10, "Caller was above the timing load limit");
      }
    }
  }
  const third = separate?.runs.length ? summarizeRuns(separate.runs, separate.topology,
    { split: true, threeHosts: true, separateRounds }) : { summary: [], failedSamples: 0, successfulRemoteProducers: 0 };
  const results = [bulk, identical, split, third];
  const bootIds = [record.sessions, record.distinctArchiveShards.sessions, record.separateCaller?.sessions ?? []].flatMap(sessions =>
    sessions.flatMap(({ bootIds }) => {
      assert.equal(bootIds.length, 2);
      assert.ok(bootIds.every(id => /^[0-9a-f-]{36}$/.test(id)));
      return bootIds;
    }));
  assert.equal(new Set(bootIds).size, bootIds.length, "Repeated guest boot ID");
  const byLink = (left, right) => left.link.localeCompare(right.link) || left.producers - right.producers;
  return {
    checks: {
      failedSamples: results.reduce((sum, item) => sum + item.failedSamples, 0),
      verifiedBootIds: bootIds.length,
      successfulRemoteProducers: results.reduce((sum, item) => sum + item.successfulRemoteProducers, 0),
      excludedTuningSamples: record.tuning.runs.length,
    },
    summary: [...bulk.summary.sort(byLink), ...split.summary.sort(byLink), ...third.summary],
    identicalArchiveSummary: identical.summary.sort(byLink),
  };
}

export function verifyRecord(record) {
  const derived = summarizeRecord(record);
  assert.equal(derived.checks.failedSamples, 0, "Retained samples failed verification");
  assert.deepEqual(record.checks, derived.checks, "Record counts differ from raw samples");
  assert.deepEqual(record.summary, derived.summary, "Record summary differs from raw samples");
  assert.deepEqual(record.identicalArchiveSummary, derived.identicalArchiveSummary, "Identical-archive summary differs from raw samples");
  return derived;
}

if (import.meta.main) {
  const [file, option] = process.argv.slice(2);
  assert.ok(file && (option === undefined || option === "--recompute"), "Pass RECORD [--recompute]");
  const record = JSON.parse(readFileSync(file, "utf8"));
  console.log(JSON.stringify(option === "--recompute" ? summarizeRecord(record) : verifyRecord(record), null, 2));
}
