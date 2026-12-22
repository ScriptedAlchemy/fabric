import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { archiveMount, verifyArchiveInput, verifyArchiveMount, verifyLiveArchive } from "./archive.mjs";
import { measurementPlan, MiB } from "./plan.mjs";
import { bootId, hostSnapshot, sha256 } from "./snapshot.mjs";

const producer = "/work/producer.sh";
const emit = value => console.log(JSON.stringify(value));

export function verifyTopology(topology, hosts, report, { minStdout = 1 } = {}) {
  const roles = ["caller", "origin", "peer"];
  assert.equal(new Set(roles.map(role => hosts[role]?.machineIdSha256)).size, roles.length, "Expected three distinct physical hosts");
  for (const role of roles) {
    const { host, machineIdSha256, virtualization } = hosts[role];
    assert.match(machineIdSha256, /^[a-f0-9]{64}$/);
    assert.equal(host, topology[role].host, "Unexpected " + role + " host");
    assert.equal(machineIdSha256, topology[role].machineIdSha256, "Unexpected " + role + " machine identity");
    assert.equal(virtualization, "none", role + " must be a physical host");
  }
  if (report === undefined) return;
  assert.equal(report.members.length, 2);
  const { caller, origin, peer } = topology;
  const shared = "/run/fabric-span/shared";
  for (const role of ["origin", "peer"]) {
    const member = report.members.find(item => item.provider.name === role);
    assert.ok(member, "Missing " + role + " guest receipt");
    const verifyTransfer = (kind, protocol, sender, receiver, at) => {
      const transfers = member.transfers.filter(item => item.kind === kind && item.at === at);
      assert.equal(transfers.length, 1, role + " " + kind + " " + (at ?? "") + " transfer count");
      assert.equal(transfers[0].protocol, protocol, role + " " + kind + " " + (at ?? "") + " protocol");
      assert.deepEqual(transfers[0].links, [{ sender, receiver }], role + " " + kind + " " + (at ?? "") + " endpoints");
    };
    verifyTransfer("job", "tls", caller.lan, topology[role].lan);
    verifyTransfer("mount", "tls", topology[role].lan, caller.lan, shared);
    if (role === "peer") verifyTransfer("mount", "rdma", peer.direct, origin.direct, "/work");
    else assert.ok(!member.transfers.some(item => item.kind === "mount" && item.at === "/work"));
  }
  const [alpha, beta] = ["origin", "peer"].map(role => report.members.find(member => member.provider.name === role));
  const [atOrigin, atPeer] = [[alpha, beta, origin, peer], [beta, alpha, peer, origin]].map(([member, other, here, there]) => {
    const links = member.transfers.filter(transfer => transfer.kind === "span-link");
    assert.equal(links.length, 1, member.provider.name + " Span stream link count");
    const link = links[0];
    assert.equal(link.peer, other.provider.id, "Span stream provider identity");
    assert.equal(link.protocol, "tls", "Span stream protocol");
    assert.deepEqual(link.links, [{ sender: here.direct, receiver: there.direct }], "Span stream endpoints");
    return link;
  });
  assert.deepEqual(atOrigin.received, atPeer.sent, "Placed stream byte counts");
  assert.deepEqual(atOrigin.sent, atPeer.received, "Placed credit byte counts");
  for (const bytes of [atPeer.sent.stdout, atPeer.received.credit]) {
    assert.ok(Number.isSafeInteger(bytes) && bytes >= minStdout, "Missing placed stream or credit bytes");
  }
}

function verifyCommand(result, { origin, peer, producers, members }) {
  assert.equal(result.exitCode, 0, "Span command failed: " + (result.error ?? result.stderr));
  assert.equal(result.signal, null, "Span command terminated by signal");
  assert.deepEqual(result.truncated, { stdout: false, stderr: false });
  assert.equal(result.stderr, "", "Span command produced unexpected diagnostics");
  const roots = result.processes.filter(record => record.provider.name === origin && record.argv0 === "/bin/sh");
  assert.equal(roots.length, 1, "Expected one successful origin root");
  assert.deepEqual(roots[0].exit, { status: 0 }, "Origin root failed");
  const placed = result.processes.filter(record => record.provider.name === peer && record.argv0 === producer && record.exit.status === 0);
  assert.equal(placed.length, producers, "Missing successful placed producers");
  assert.equal(result.processes.length, producers + 1, "Unexpected placed processes");
  if (members) {
    for (const process of result.processes) {
      const provider = members.find(member => member.provider.name === process.provider.name)?.provider;
      assert.ok(provider && process.provider.id === provider.id, "Process ran on a different provider than its Span member");
    }
  }
}

export function verifySample(result, { hashes, origin, peer, producers, members }) {
  verifyCommand(result, { origin, peer, producers, members });
  assert.equal(hashes.length, producers + 1, "Expected a digest for each producer and the origin");
  const expected = hashes.map((hash, index) => (index + 1) + " " + hash).sort();
  assert.deepEqual(result.stdout.trimEnd().split("\n").sort(), expected, "Span output digests differ");
  return hashes;
}

export function verifyArchivePreparation(result, expectedSources, members) {
  verifyCommand(result, { origin: "origin", peer: "peer", producers: 1, members });
  const lines = result.stdout.split("\n");
  assert.equal(lines.pop(), "", "Expected a newline after the archive proof");
  assert.equal(lines.length, 2, "Expected two archive shards");
  const archive = lines.map((line, index) => {
    const fields = line.match(/^([12]) ([a-f0-9]{64}) ([a-f0-9]{64}) ([1-9][0-9]*)$/);
    assert.ok(fields, "Malformed archive proof for shard " + (index + 1));
    const [, id, source, output, size] = fields;
    assert.equal(Number(id), index + 1, "Unexpected archive shard ID");
    const bytes = Number(size);
    assert.ok(Number.isSafeInteger(bytes), "Archive byte count exceeds the safe integer range");
    return { source, output, bytes };
  });
  assert.notEqual(archive[0].source, archive[1].source, "Archive shards must contain different source bytes");
  assert.notEqual(archive[0].output, archive[1].output, "Archive shards must produce different gzip output");
  assert.deepEqual(archive.map(shard => shard.source), expectedSources, "Guest archive source differs from staged input");
  return archive;
}

const command = [
  "set -o pipefail",
  "kind=$1 mode=$2 producers=$3 bytes=$4 block=$5",
  "pids=",
  "for i in $(seq 1 \"$producers\"); do",
  "  (",
  "    if [ \"$mode\" = relay ]; then",
  '      hash=$(FABRIC_SPAN=remote /work/producer.sh "$kind" data "$i" "$bytes" "$block" | sha256sum)',
  "    else",
  '      hash=$(FABRIC_SPAN=remote /work/producer.sh "$kind" digest "$i" "$bytes" "$block")',
  "    fi",
  "    printf '%s %s\\n' \"$i\" \"${hash%% *}\"",
  "  ) & pids=\"$pids $!\"",
  "done",
  // The origin computes a separate shard in both arms, including the digest-only control.
  'hash=$(/work/producer.sh "$kind" digest "$((producers + 1))" "$bytes" "$block")',
  "printf '%s %s\\n' \"$((producers + 1))\" \"${hash%% *}\"",
  'status=0; for pid in $pids; do wait "$pid" || status=1; done; exit "$status"',
].join("\n");

export function expectedBytes(producers, bytes, prefix) {
  const zeros = Buffer.alloc(Math.min(MiB, bytes));
  return Array.from({ length: producers + 1 }, (_, index) => {
    const digest = createHash("sha256");
    digest.update(prefix + ":" + (index + 1) + "\n");
    for (let sent = 0; sent < bytes; sent += zeros.length) digest.update(zeros.subarray(0, bytes - sent));
    return digest.digest("hex");
  });
}

async function measure() {
  const { topology: path, cases, plans, cpus, memoryMiB, rounds, usesArchives } = measurementPlan(process.argv.slice(2));
  const topology = JSON.parse(readFileSync(path, "utf8"));
  const { caller, origin, peer } = topology;
  assert.ok(caller.home && caller.interfaces.length && origin.interfaces.length && peer.interfaces.length);
  const publication = process.env.FABRIC_RELAY_ARCHIVE;
  if (usesArchives) assert.ok(publication, "Archive measurement requires an origin publication from run.py");
  const snapshotsIn = createInterface({ input: process.stdin });
  const stopped = new AbortController();
  snapshotsIn.once("close", () => stopped.abort(new Error("The relay launcher closed its input")));
  const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(40 * 60_000)]);
  const replies = snapshotsIn[Symbol.asyncIterator]();
  async function snapshot(phase, label) {
    const local = hostSnapshot(caller.interfaces);
    emit({ snapshot: { phase, label, caller: local } });
    const { value, done } = await replies.next();
    assert.ok(!done, "Host probe stopped during " + phase);
    const hosts = { ...JSON.parse(value), caller: local };
    verifyTopology(topology, hosts);
    return hosts;
  }
  try {
    let archiveInput;
    if (usesArchives) {
      const { value } = await replies.next();
      archiveInput = verifyArchiveInput(value && JSON.parse(value), topology, publication);
    }
    const originProvider = archiveInput?.exporter ?? "origin";
    const mount = archiveInput ? archiveMount(archiveInput) : { export: "relay-input", at: "/work", mode: "ro" };
    const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const image = "build/native-vm/arm64/";
    const hashes = Object.fromEntries(["Image", "initramfs.cpio.gz", "manifest.json"].map(file => [file, sha256(readFileSync(image + file))]));
    const { openSpan } = await import("../../../packages/cli/src/span-open.ts");
    const streamPath = "provider-tls";
    emit({ setup: { checkout, streamPath, caller: hostname(), callerPid: process.pid, node: process.version, cpus, memoryMiB, cases,
      topology, hashes, ...(archiveInput && { archiveInput }) } });
    const streamHashes = new Map(plans.filter(plan => plan.kind === "stream").map(plan =>
      [plan, expectedBytes(plan.producers, plan.bytes, "relay-check")]));
    let failures = 0;
    for (let round = 0; round < rounds; round++) {
      const active = "compute-lan/" + round;
      const startup = await snapshot("admission", active);
      assert.ok(Number(startup.caller.load.split(" ")[0]) <= 10, "Caller load exceeds 10 before admission: " + startup.caller.load);
      assert.ok(startup.caller.availableKiB >= 30 * 1024 ** 2, "Caller has less than 30 GiB available");
      for (const host of [startup.origin, startup.peer]) {
        assert.ok(host.availableKiB >= (20480 + memoryMiB) * 1024, "Guest would cross memory floor on " + host.host);
        assert.ok(host.diskAvailableGiB >= 60, "Host disk below diagnostic floor on " + host.host);
      }
      if (archiveInput) await verifyLiveArchive(archiveInput, caller.home, signal);
      signal.throwIfAborted();
      const diagnostics = [];
      const awaiting = performance.now();
      const span = await openSpan({ home: caller.home, providers: [originProvider, "peer"], origin: originProvider, backend: "native-vm", cpus, memoryMiB,
        deadlineMs: 120_000, signal, mounts: [mount],
        onDiagnostic(provider, text) { diagnostics.push({ provider: provider.name, text }); } });
      const openMs = performance.now() - awaiting;
      let archivePreparation;
      let minStdout = 0;
      try {
        const boot = await span.run("/bin/sh", ["-ec", 'cat ' + bootId + '; FABRIC_SPAN=remote /work/producer.sh boot'], { env: { FABRIC_SPAN: "local" } });
        const bootIds = boot.stdout.trim().split("\n");
        assert.equal(boot.exitCode, 0, boot.error ?? boot.stderr);
        assert.equal(bootIds.length, 2);
        assert.ok(bootIds.every(id => /^[0-9a-f-]{36}$/.test(id)) && bootIds[0] !== bootIds[1], "Guests must have different boot IDs");
        assert.ok(boot.processes.some(p => p.provider.name === "peer" && p.argv0 === producer && p.exit.status === 0));
        emit({ opened: { active, openMs, members: span.members, bootIds, startup } });
        let archive;
        if (archiveInput) {
          archivePreparation = await span.run("/bin/sh", ["-ec", 'FABRIC_SPAN=remote /work/producer.sh prepare 1; /work/producer.sh prepare 2'],
            { env: { FABRIC_SPAN: "local" } });
          archive = verifyArchivePreparation(archivePreparation, topology.archiveSha256, span.members);
        }
        for (const plan of plans) {
          const { kind, producers, bytes, block } = plan;
          const sampleHashes = kind === "archive" ? archive.map(shard => shard.output) : streamHashes.get(plan);
          for (const mode of round % 2 ? ["digest", "relay"] : ["relay", "digest"]) {
            const trial = active + "/" + kind + "/" + producers + "/" + bytes + "/" + block + "/" + mode;
            const before = await snapshot("before", trial);
            assert.ok(Number(before.caller.load.split(" ")[0]) <= 10, "Caller load exceeds 10 before " + trial + ": " + before.caller.load);
            assert.ok(before.caller.availableKiB >= 30 * 1024 ** 2, "Caller has less than 30 GiB available");
            const cpuBefore = process.cpuUsage();
            const callerThreadBefore = process.threadCpuUsage();
            const loopBefore = performance.eventLoopUtilization();
            const start = performance.now();
            const result = await span.run("/bin/sh", ["-ec", command, "measure", kind, mode, String(producers), String(bytes), String(block)],
              { env: { FABRIC_SPAN: "local" }, signal: AbortSignal.timeout(180_000) });
            const ms = performance.now() - start;
            const cpuUs = process.cpuUsage(cpuBefore);
            const callerThreadUs = process.threadCpuUsage(callerThreadBefore);
            const eventLoop = performance.eventLoopUtilization(loopBefore);
            const after = await snapshot("after", trial);
            const payloadBytes = kind === "archive" ? archive[0].bytes : sampleHashes.slice(0, producers).reduce(
              (total, _, index) => total + bytes + Buffer.byteLength("relay-check:" + (index + 1) + "\n"), 0);
            const sample = { trial, round, mode, ...plan, payloadBytes, ms, cpuUs, callerThreadUs, eventLoop, before, after, result,
              ...(kind === "archive" && { archive }) };
            try {
              verifySample(result, { hashes: sampleHashes, origin: "origin", peer: "peer", producers, members: span.members });
              if (mode === "relay") minStdout += payloadBytes;
              assert.ok(Number(after.caller.load.split(" ")[0]) <= 10, "Caller load exceeds 10 after " + trial + ": " + after.caller.load);
            } catch (error) {
              sample.failure = error.message;
              failures++;
            }
            emit({ sample });
          }
        }
      } finally {
        const report = await span.close();
        emit({ closed: { active, report: { ...report, records: report.records.length }, diagnostics,
          ...(archivePreparation && { archivePreparation }) } });
        assert.equal(report.error, undefined);
        assert.deepEqual(report.members.flatMap(member => member.warning ?? []), [], "every member must last the whole run");
        assert.equal(report.cleanup, undefined);
        verifyTopology(topology, startup, report, { minStdout: Math.max(1, minStdout) });
        if (archiveInput) verifyArchiveMount(archiveInput, report);
        for (const member of report.members) {
          assert.equal(member.backend?.hypervisor, "kvm");
          assert.equal(member.backend.nativeLinuxImage, hashes["manifest.json"]);
          assert.equal(member.onlineCpus, cpus);
        }
      }
    }
    assert.equal(failures, 0, "One or more samples failed verification");
  } finally {
    snapshotsIn.close();
    process.stdin.pause();
  }
}

if (import.meta.main) await measure();
