import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statfsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const producer = "/work/producer.sh";
const bootId = "/proc/sys/kernel/random/boot_id";
const MiB = 1024 * 1024;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const emit = value => console.log(JSON.stringify(value));

export function verifySample(result, { hashes, origin, peer, producers }) {
  assert.equal(result.exitCode, 0, "Span command failed: " + (result.error ?? result.stderr));
  assert.equal(result.signal, null, "Span command terminated by signal");
  assert.deepEqual(result.truncated, { stdout: false, stderr: false });
  assert.equal(result.stderr, "", "Span command produced unexpected diagnostics");
  const expected = hashes.map((hash, index) => (index + 1) + " " + hash).sort();
  assert.deepEqual(result.stdout.trimEnd().split("\n").sort(), expected, "Span output digests differ");
  const roots = result.processes.filter(record => record.provider.name === origin && record.argv0 === "/bin/sh");
  assert.equal(roots.length, 1, "Expected one successful origin root");
  assert.deepEqual(roots[0].exit, { status: 0 });
  const placed = result.processes.filter(record => record.provider.name === peer && record.argv0 === producer && record.exit.status === 0);
  assert.equal(placed.length, producers, "Missing successful placed producers");
  assert.equal(result.processes.length, producers + 1, "Unexpected placed processes");
  return hashes;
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

function hostSnapshot(interfaces) {
  const path = "/sys/class/net/";
  const counters = name => Object.fromEntries(["rx_bytes", "tx_bytes", "rx_dropped", "tx_dropped"].map(counter =>
    [counter, Number(readFileSync(path + name + "/statistics/" + counter, "utf8"))]));
  const { bavail, bsize } = statfsSync(homedir());
  return { at: new Date().toISOString(), host: hostname(),
    load: readFileSync("/proc/loadavg", "utf8").trim(),
    availableKiB: Number(readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)/m)[1]),
    diskAvailableGiB: bavail * bsize / 1024 ** 3,
    cpu: readFileSync("/proc/stat", "utf8").split("\n")[0],
    cpuPressure: readFileSync("/proc/pressure/cpu", "utf8").trim(),
    interfaces: Object.fromEntries(interfaces.map(name => [name, counters(name)])) };
}

function expectedBytes(producers, bytes, prefix) {
  const zeros = Buffer.alloc(Math.min(MiB, bytes));
  return Array.from({ length: producers + 1 }, (_, index) => {
    const digest = createHash("sha256");
    digest.update(prefix + ":" + (index + 1) + "\n");
    for (let sent = 0; sent < bytes; sent += zeros.length) digest.update(zeros.subarray(0, bytes - sent));
    return digest.digest("hex");
  });
}

async function measure() {
  const { values } = parseArgs({ options: {
    links: { type: "string", multiple: true }, cases: { type: "string", multiple: true },
    rounds: { type: "string", default: "5" }, cpus: { type: "string", default: "4" },
    "memory-mib": { type: "string", default: "4096" }, snapshots: { type: "boolean" },
    interface: { type: "string", multiple: true, default: [] },
  } });
  const { links, cases, snapshots } = values;
  assert.ok(links?.length && cases?.length, "Pass --links LABEL,HOME,ORIGIN_IP,PEER_IP and --cases COUNT,MiB,KiB or archive");
  const cpus = Number(values.cpus), memoryMiB = Number(values["memory-mib"]), rounds = Number(values.rounds);
  assert.ok(Number.isInteger(cpus) && cpus > 0 && cpus <= 4);
  assert.ok(Number.isInteger(memoryMiB) && memoryMiB > 0 && memoryMiB <= 4096);
  assert.ok(Number.isInteger(rounds) && rounds > 0);
  const signal = AbortSignal.timeout(40 * 60_000);
  const snapshotsIn = snapshots ? createInterface({ input: process.stdin }) : undefined;
  const replies = snapshotsIn?.[Symbol.asyncIterator]();
  async function snapshot(phase, label) {
    const local = hostSnapshot(values.interface);
    if (!replies) return { local };
    emit({ snapshot: { phase, label, local } });
    const { value, done } = await replies.next();
    assert.ok(!done, "Host probe stopped during " + phase);
    return { local, ...JSON.parse(value) };
  }
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const image = "build/native-vm/arm64/";
  const hashes = Object.fromEntries(["Image", "initramfs.cpio.gz", "manifest.json"].map(file => [file, sha256(readFileSync(image + file))]));
  const { openSpan } = await import("../../../packages/cli/src/span-open.ts");
  emit({ setup: { checkout, caller: hostname(), callerPid: process.pid, node: process.version, cpus, memoryMiB, cases, links, hashes } });
  const configurations = links.map(link => {
    const [label, home, originAddress, peerAddress] = link.split(",");
    assert.ok(label && home && originAddress && peerAddress, "Incomplete link configuration");
    return { label, home, originAddress, peerAddress };
  });
  const plans = cases.map(item => {
    if (item === "archive") return { kind: "archive", producers: 1, bytes: 0, block: 0 };
    const [producers, size, chunk] = item.split(",").map(Number);
    assert.ok([1, 8, 32].includes(producers) && Number.isInteger(size) && size > 0 && size <= 512);
    assert.ok([16, 64, 256, 1024].includes(chunk) && (size * 1024) % chunk === 0);
    return { kind: "stream", producers, bytes: size * MiB, block: chunk * 1024 };
  });
  const streamHashes = new Map(plans.filter(plan => plan.kind === "stream").map(plan =>
    [plan, expectedBytes(plan.producers, plan.bytes, "relay-check")]));
  let failures = 0;
  try {
    // Alternate whole sessions so each host admits only one guest of the selected size. Each session uses both hosts.
    for (let round = 0; round < rounds; round++) {
      for (const { label, home, originAddress, peerAddress } of configurations) {
        const active = label + "/" + round;
        const startup = await snapshot("admission", active);
        for (const host of Object.values(startup)) {
          assert.ok(host.availableKiB >= (20480 + memoryMiB) * 1024, "Guest would cross memory floor on " + host.host);
          assert.ok(host.diskAvailableGiB >= 60, "Host disk below diagnostic floor on " + host.host);
        }
        const diagnostics = [];
        const awaiting = performance.now();
        const span = await openSpan({ home, providers: ["origin", "peer"], origin: "origin", backend: "native-vm", cpus, memoryMiB,
          deadlineMs: 120_000, signal, mounts: [{ export: "relay-input", at: "/work", mode: "ro" }],
          onDiagnostic(provider, text) { diagnostics.push({ provider: provider.name, text }); } });
        const openMs = performance.now() - awaiting;
        try {
          const boot = await span.run("/bin/sh", ["-ec", 'cat ' + bootId + '; FABRIC_SPAN=remote /work/producer.sh boot'], { env: { FABRIC_SPAN: "local" } });
          const bootIds = boot.stdout.trim().split("\n");
          assert.equal(boot.exitCode, 0, boot.error ?? boot.stderr);
          assert.equal(bootIds.length, 2);
          assert.ok(bootIds.every(id => /^[0-9a-f-]{36}$/.test(id)) && bootIds[0] !== bootIds[1], "Guests must have different boot IDs");
          assert.ok(boot.processes.some(p => p.provider.name === "peer" && p.argv0 === producer && p.exit.status === 0));
          emit({ opened: { active, openMs, members: span.members, bootIds } });
          let archive;
          if (plans.some(plan => plan.kind === "archive")) {
            const prepared = await span.run("/bin/sh", ["-ec", 'FABRIC_SPAN=remote /work/producer.sh prepare 1; /work/producer.sh prepare 2'],
              { env: { FABRIC_SPAN: "local" } });
            assert.equal(prepared.exitCode, 0, prepared.error ?? prepared.stderr);
            archive = prepared.stdout.trim().split("\n").map(line => {
              const [source, output, size] = line.split(" ");
              assert.match(source, /^[0-9a-f]{64}$/);
              assert.match(output, /^[0-9a-f]{64}$/);
              assert.ok(Number(size) > 0);
              return { source, output, bytes: Number(size) };
            });
            assert.equal(archive.length, 2);
            assert.notEqual(archive[0].source, archive[1].source, "Archive shards must contain different bytes");
            assert.ok(prepared.processes.some(p => p.provider.name === "peer" && p.argv0 === producer && p.exit.status === 0));
          }
          for (const plan of plans) {
            const { kind, producers, bytes, block } = plan;
            const sampleHashes = kind === "archive" ? archive.map(shard => shard.output) : streamHashes.get(plan);
            for (const mode of round % 2 ? ["digest", "relay"] : ["relay", "digest"]) {
              const trial = active + "/" + kind + "/" + producers + "/" + bytes + "/" + block + "/" + mode;
              const before = await snapshot("before", trial);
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
              const sample = { trial, round, label, mode, ...plan, payloadBytes, ms, cpuUs, callerThreadUs, eventLoop, before, after, result,
                ...(kind === "archive" && { archive }) };
              try {
                verifySample(result, { hashes: sampleHashes, origin: "origin", peer: "peer", producers });
              } catch (error) {
                sample.failure = error.message;
                failures++;
              }
              emit({ sample });
            }
          }
        } finally {
          const report = await span.close();
          emit({ closed: { active, report: { ...report, records: report.records.length }, diagnostics } });
          assert.equal(report.error, undefined);
          assert.equal(report.cleanup, undefined);
          assert.equal(report.members.length, 2);
          for (const member of report.members) {
            assert.equal(member.backend?.hypervisor, "kvm");
            assert.equal(member.backend.nativeLinuxImage, hashes["manifest.json"]);
            const job = member.transfers.find(transfer => transfer.kind === "job");
            assert.equal(job?.protocol, "tls");
            assert.deepEqual(job.links, [{ sender: originAddress, receiver: member.provider.name === "origin" ? originAddress : peerAddress }]);
            assert.equal(member.onlineCpus, cpus);
          }
        }
      }
    }
    assert.equal(failures, 0, "One or more samples failed verification");
  } finally {
    snapshotsIn?.close();
  }
}

if (import.meta.main) await measure();
