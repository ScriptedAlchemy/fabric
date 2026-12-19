import "./private-home.mjs";
import { verifyRecord } from "../scripts/measure-span/relay/summarize.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { verifyArchiveInput, verifyArchiveMount } from "../scripts/measure-span/relay/archive.mjs";
import { expectedBytes, verifyArchivePreparation, verifySample } from "../scripts/measure-span/relay/measure.mjs";
import { MiB } from "../scripts/measure-span/relay/plan.mjs";

const results = new URL("../demos/cluster/results/", import.meta.url);
const read = name => JSON.parse(readFileSync(new URL(name, results), "utf8"));

function range(values) {
  assert.equal(values.length, 5);
  const sorted = values.toSorted((a, b) => a - b);
  const rounded = i => Number(sorted[i].toFixed(3));
  return { median: rounded(2), min: rounded(0), max: rounded(4) };
}

test("the two-host stream comparison accounts for the output, return credits and CPU of every measured pair", () => {
  const record = read("span-direct-two-host-2026-12-14.json");
  const { rounds } = record;
  assert.equal(rounds.length, 5);
  const plan = rounds[0].setup.plan;
  assert.notEqual(plan.origin.machineIdSha256, plan.peer.machineIdSha256);
  assert.notEqual(plan.origin.id, plan.peer.id);
  const boots = new Set();
  const hashes = [1, 8, 32].map(n => expectedBytes(n, 128 * MiB / n, "relay-check"));
  const cases = [1, 8, 32].map(producers => ({ kind: "stream", producers, bytes: 128 * MiB / producers, block: 256 * 1024 }));
  cases.push({ kind: "archive", producers: 1, bytes: 0, block: 0 });
  const pairs = cases.map(() => []);
  let commands = 0, remote = 0;
  for (const [round, { setup, opened, closed, samples, withdrawn }] of rounds.entries()) {
    assert.deepEqual(setup.plan, plan);
    assert.deepEqual([setup.checkout, setup.mode, setup.round, setup.streamPath, withdrawn],
      [record.revision, "run", round, "provider-tls", true]);
    const { members, error, cleanup } = closed.report;
    assert.deepEqual([members.length, error, cleanup, setup.cpus, setup.memoryMiB], [2, undefined, undefined, 20, 4096]);
    const links = ["origin", "peer"].map((name, index) => {
      const member = members.find(m => m.member === name);
      assert.equal(member.provider.id, plan[name].id);
      assert.equal(member.backend.hypervisor, "kvm");
      assert.equal(member.backend.nativeLinuxImage, record.manifestSha256);
      assert.equal(member.onlineCpus, setup.cpus);
      const boot = opened.bootIds[index];
      assert.ok(closed.diagnostics.some(d => d.provider === name && d.text.trim() === "fabric-span: boot-id=" + boot));
      boots.add(boot);
      const streams = member.transfers.filter(t => t.kind === "span-link");
      assert.equal(streams.length, 1);
      const [link] = streams;
      const other = name === "origin" ? "peer" : "origin";
      assert.equal(link.peer, plan[other].id);
      assert.equal(link.protocol, "tls");
      assert.deepEqual(link.links, [{ sender: record.endpoints[name], receiver: record.endpoints[other] }]);
      return link;
    });
    const proof = verifyArchiveInput(setup.archiveInput, plan, setup.archiveInput.name);
    verifyArchiveMount(proof, closed.report);
    const archive = verifyArchivePreparation(closed.archivePreparation, plan.archiveSha256, members);
    assert.equal(samples.length, cases.length * 2);
    let payload = 0;
    for (const [i, { kind, producers, bytes, block }] of cases.entries()) {
      const ordered = samples.slice(2 * i, 2 * i + 2);
      assert.deepEqual(ordered.map(s => s.mode), round % 2 ? ["digest", "relay"] : ["relay", "digest"]);
      for (const s of ordered) {
        assert.deepEqual([s.kind, s.producers, s.bytes, s.block, s.round], [kind, producers, bytes, block, round]);
        for (const host of ["origin", "peer"]) for (const snapshot of [s.before[host], s.after[host]]) {
          assert.equal(snapshot.machineIdSha256, plan[host].machineIdSha256);
          assert.equal(snapshot.virtualization, "none");
        }
        verifySample(s.result, { origin: "origin", peer: "peer", producers, members,
          hashes: hashes[i] ?? archive.map(shard => shard.output) });
        assert.equal(s.payloadBytes, kind === "archive" ? archive[0].bytes : Array.from({ length: producers },
          (_, j) => bytes + Buffer.byteLength("relay-check:" + (j + 1) + "\n")).reduce((a, b) => a + b));
        if (s.mode === "relay") payload += s.payloadBytes;
        commands++;
        remote += producers;
      }
      pairs[i].push(round % 2 ? ordered.reverse() : ordered);
    }
    const [origin, peer] = links;
    assert.deepEqual(origin.received, peer.sent);
    assert.deepEqual(origin.sent, peer.received);
    assert.ok(peer.sent.stdout >= payload && peer.received.credit >= payload);
  }
  assert.equal(boots.size, 10);
  assert.equal(record.measuredCommands, commands);
  assert.equal(record.successfulRemoteProducers, remote);
  const cpu = ({ user, system }) => (user + system) / 1000;
  assert.deepEqual(record.summary, cases.map(({ kind, producers }, i) => {
    const collect = fn => range(pairs[i].map(([full, digest]) => fn(full, digest)));
    return { kind, producers, pairs: pairs[i].length,
      fullOutputMs: collect(full => full.ms), digestMs: collect((_, digest) => digest.ms),
      fullOutputCallerCpuMs: collect(full => cpu(full.cpuUs)), digestCallerCpuMs: collect((_, digest) => cpu(digest.cpuUs)),
      fullOutputCallerThreadPctOfOneCore: collect(full => 100 * cpu(full.callerThreadUs) / full.ms),
      pairedDifferenceMs: collect((full, digest) => full.ms - digest.ms),
      ...(kind === "stream" && { outputMiBPerSecond: collect(full => full.payloadBytes * 1000 / MiB / full.ms) }) };
  }));
});

test("five three-host rounds deliver the peer output and return credit on the direct link", () => {
  const record = read("span-direct-three-host-2026-12-15.json");
  const { setup, runs, sessions, receipts } = record.separateCaller;
  assert.equal(setup.hashes.Image, record.kernelSha256);
  assert.equal(setup.checkout, record.revision);
  assert.deepEqual([sessions.length, receipts.length, runs.length], [5, 5, 40]);
  const { checks, summary } = verifyRecord({
    runs: [], sessions: [], distinctArchiveShards: { runs: [], sessions: [] }, tuning: { runs: [] }, ...record,
  });
  assert.deepEqual([checks.verifiedBootIds, checks.successfulRemoteProducers], [10, 420]);
  assert.deepEqual(summary.map(row => [row.kind, row.producers, row.pairs]), [
    ["stream", 1, 5], ["stream", 8, 5], ["stream", 32, 5], ["archive", 1, 5],
  ]);
});
