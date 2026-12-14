import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { verifyRecord } from "../scripts/measure-span/relay/summarize.mjs";
import { verifySample, verifyTopology } from "../scripts/measure-span/relay/measure.mjs";

const digest = "ab".repeat(32);
const originDigest = "cd".repeat(32);
const expected = { hashes: [digest, digest, originDigest], origin: "origin", peer: "peer", producers: 2 };
const root = { provider: { name: "origin" }, argv0: "/bin/sh", exit: { status: 0 } };
const producer = { provider: { name: "peer" }, argv0: "/work/producer.sh", exit: { status: 0 } };
const result = { exitCode: 0, signal: null, stdout: `1 ${digest}\n2 ${digest}\n3 ${originDigest}\n`, stderr: "",
  truncated: { stdout: false, stderr: false }, processes: [root, producer, producer] };

test("a relay sample requires every expected digest and successful producer placement", () => {
  assert.deepEqual(verifySample(result, expected), expected.hashes);
  for (const stdout of [result.stdout.replace("2 ", "1 "), result.stdout.replace(originDigest, digest),
    result.stdout.split("\n").slice(0, 2).join("\n")]) {
    assert.throws(() => verifySample({ ...result, stdout }, expected), /digests/);
  }
  for (const misplaced of [{ ...producer, provider: root.provider }, { ...producer, exit: { signal: 9 } }]) {
    assert.throws(() => verifySample({ ...result, processes: [root, producer, misplaced] }, expected), /placed producers/);
  }
  assert.throws(() => verifySample({ ...result, exitCode: 1 }, expected), /command/);
  assert.throws(() => verifySample({ ...result, signal: "SIGKILL" }, expected), /signal/);
  assert.throws(() => verifySample({ ...result, processes: [{ ...root, exit: { status: 1 } }, producer, producer] }, expected), /Origin root failed/);
});

const endpoint = (host, hash, lan, direct) => ({ host, machineIdSha256: hash.repeat(64), lan, direct });
const topology = {
  caller: endpoint("acer", "a", "192.168.231.167"),
  origin: endpoint("node-alpha", "b", "192.168.231.248", "10.203.0.2"),
  peer: endpoint("node-beta", "c", "192.168.231.63", "10.203.0.1"),
};
const observed = Object.fromEntries(Object.entries(topology).map(([role, host]) =>
  [role, { host: host.host, machineIdSha256: host.machineIdSha256, virtualization: "none" }]));
const transfer = (kind, protocol, sender, receiver, at) => ({ kind, protocol, links: [{ sender, receiver }], ...(at && { at }) });
const report = { members: [
  { provider: { name: "origin" }, transfers: [
    transfer("job", "tls", topology.caller.lan, topology.origin.lan),
    transfer("mount", "tls", topology.origin.lan, topology.caller.lan, "/run/fabric-span/shared"),
  ] },
  { provider: { name: "peer" }, transfers: [
    transfer("job", "tls", topology.caller.lan, topology.peer.lan),
    transfer("mount", "rdma", topology.peer.direct, topology.origin.direct, "/work"),
    transfer("mount", "tls", topology.peer.lan, topology.caller.lan, "/run/fabric-span/shared"),
  ] },
] };

test("a three-endpoint result requires separate physical hosts, both caller LAN legs and the provider direct mount", () => {
  verifyTopology(topology, observed, report);
  assert.throws(() => verifyTopology(topology, { ...observed, peer: { ...observed.peer,
    machineIdSha256: observed.origin.machineIdSha256 } }, report), /physical hosts/);
  assert.throws(() => verifyTopology(topology, { ...observed, caller: { ...observed.caller,
    virtualization: "kvm" } }, report), /physical host/);
  const changePeer = (index, replacement) => ({ members: [report.members[0], {
    ...report.members[1], transfers: report.members[1].transfers.map((item, i) => i === index ? replacement : item),
  }] });
  assert.throws(() => verifyTopology(topology, observed, changePeer(0,
    transfer("job", "tls", topology.origin.lan, topology.peer.lan))), /peer job/);
  assert.throws(() => verifyTopology(topology, observed, changePeer(1,
    transfer("mount", "tls", topology.peer.lan, topology.origin.lan, "/work"))), /peer.*work/);
  assert.throws(() => verifyTopology(topology, observed, changePeer(2,
    transfer("mount", "rdma", topology.peer.direct, topology.origin.direct, "/run/fabric-span/shared"))), /peer.*shared/);
});

test("the issue 59 record regenerates its summaries and excludes unverifiable tuning trials", () => {
  const record = JSON.parse(readFileSync(new URL("../demos/cluster/results/span-process-relay-issue-59-2026-12-14.json", import.meta.url)));
  const derived = verifyRecord(record);
  assert.equal(derived.checks.excludedTuningSamples, record.tuning.runs.length);
  assert.equal(derived.checks.failedSamples, 0);
  assert.equal(derived.identicalArchiveSummary.length, 2);
  assert.ok(derived.summary.every(entry => entry.kind !== "archive" || !("relayedMiBPerSecond" in entry)));
  record.summary[0].pairs++;
  assert.throws(() => verifyRecord(record), /summary differs/);
});
