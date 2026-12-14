import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { verifyRecord } from "../scripts/measure-span/relay/summarize.mjs";
import { verifyArchivePreparation, verifySample, verifyTopology } from "../scripts/measure-span/relay/measure.mjs";
import { archiveInputBacking } from "../scripts/measure-span/relay/snapshot.mjs";

const digest = "ab".repeat(32);
const originDigest = "cd".repeat(32);
const expected = { hashes: [digest, digest, originDigest], origin: "origin", peer: "peer", producers: 2 };
const root = { provider: { name: "origin" }, argv0: "/bin/sh", exit: { status: 0 } };
const producer = { provider: { name: "peer" }, argv0: "/work/producer.sh", exit: { status: 0 } };
const result = { exitCode: 0, signal: null, stdout: `1 ${digest}\n2 ${digest}\n3 ${originDigest}\n`, stderr: "",
  truncated: { stdout: false, stderr: false }, processes: [root, producer, producer] };

test("archive data and digest commands read distinct sources without a prepared copy", { skip: process.platform !== "linux" }, t => {
  const directory = mkdtempSync(join(tmpdir(), "span-relay-"));
  t.after(() => {
    chmodSync(directory, 0o700);
    rmSync(directory, { recursive: true, force: true });
  });
  const script = join(directory, "producer.sh");
  copyFileSync(new URL("../scripts/measure-span/relay/producer.sh", import.meta.url), script);
  const run = (...args) => execFileSync("bash", [script, ...args]);
  const sha256 = input => createHash("sha256").update(input).digest("hex");
  const stream = Buffer.concat([Buffer.from("relay-check:1\n"), Buffer.alloc(1024)]);
  assert.deepEqual(run("stream", "data", "1", "1024", "256"), stream);
  assert.equal(run("stream", "digest", "1", "1024", "256").toString().split(" ")[0], sha256(stream));
  const sources = [Buffer.from("packages\n".repeat(99)), Buffer.from("native\n".repeat(183))];
  const names = ["producer.sh", "source-1.tar", "source-2.tar"];
  for (const [index, source] of sources.entries()) writeFileSync(join(directory, names[index + 1]), source, { mode: 0o444 });
  chmodSync(directory, 0o500);
  const proofs = sources.map((source, index) => {
    const id = String(index + 1);
    const output = run("archive", "data", id);
    assert.deepEqual(gunzipSync(output), source);
    assert.equal(run("archive", "digest", id).toString().split(" ")[0], sha256(output));
    const proof = run("prepare", id).toString();
    assert.equal(proof, `${id} ${sha256(source)} ${sha256(output)} ${output.length}\n`);
    assert.deepEqual(readFileSync(join(directory, names[index + 1])), source);
    return proof;
  });
  assert.deepEqual(readdirSync(directory).sort(), names);
  const receipt = { ...result, stdout: proofs.join(""), processes: [root, producer] };
  const pinned = sources.map(sha256);
  const [first, second] = verifyArchivePreparation(receipt, pinned);
  assert.notEqual(first.output, second.output);

  chmodSync(directory, 0o700);
  rmSync(join(directory, names[1]));
  for (const args of [["archive", "data", "1"], ["archive", "digest", "1"], ["prepare", "1"]]) {
    const failed = spawnSync("bash", [script, ...args]);
    assert.equal(failed.error, undefined);
    assert.notEqual(failed.status, 0, args.join(" "));
  }
  writeFileSync(join(directory, names[1]), "changed source\n");
  const changed = run("prepare", "1").toString();
  assert.throws(() => verifyArchivePreparation({ ...receipt, stdout: changed + proofs[1] }, pinned), /differs from staged input/);
});

test("archive preparation refuses malformed sizes, duplicate IDs and a failed remote producer", () => {
  const output1 = "12".repeat(32);
  const output2 = "34".repeat(32);
  const line = (bytes, id = 1) => `${id} ${digest} ${output1} ${bytes}\n`;
  const second = `2 ${originDigest} ${output2} 123\n`;
  const prepared = { ...result, stdout: line(42) + second, processes: [root, producer] };
  const pinned = [digest, originDigest];
  assert.equal(verifyArchivePreparation(prepared, pinned)[0].bytes, 42);
  for (const malformed of ["0", "-1", "1e3", "2.5", "Infinity", "9007199254740992", "42 extra"]) {
    assert.throws(() => verifyArchivePreparation({ ...prepared, stdout: line(malformed) + second }, pinned), /proof|byte count/);
  }
  assert.throws(() => verifyArchivePreparation({ ...prepared, stdout: line(42, 2) + second }, pinned), /shard ID/);
  assert.throws(() => verifyArchivePreparation({ ...prepared, processes: [root, { ...producer, exit: { status: 17 } }] }, pinned),
    /placed producers/);
});

test("archive preflight inspects the real export directory and both source paths", { skip: process.platform !== "linux" }, t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "span-relay-backing-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const memory = join(directory, "memory");
  symlinkSync("/dev/shm", memory);
  assert.throws(() => archiveInputBacking(memory), /memory resolves to \/dev\/shm on tmpfs/);
  for (const id of [1, 2]) writeFileSync(join(directory, `source-${id}.tar`), "source " + id);
  let evidence;
  try {
    evidence = archiveInputBacking(directory);
  } catch (error) {
    if (!error.message.startsWith(directory + " resolves to ")) throw error;
    t.skip("Disk-backed fixture requires a local block device");
    return;
  }
  assert.equal(evidence.directory.path, directory);
  assert.deepEqual(evidence.sources.map(source => [source.id, source.path, source.device]),
    [1, 2].map(id => [id, join(directory, `source-${id}.tar`), evidence.directory.device]));
  for (const id of [1, 2]) {
    const path = join(directory, `source-${id}.tar`);
    rmSync(path);
    symlinkSync(memory, path);
    assert.throws(() => archiveInputBacking(directory), new RegExp(`source-${id}\\.tar resolves to /dev/shm on tmpfs`));
    rmSync(path);
    writeFileSync(path, "source " + id);
  }
});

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
