import "./private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { summarizeRecord, verifyRecord } from "../scripts/measure-span/relay/summarize.mjs";
import { verifyArchivePreparation, verifySample, verifyTopology } from "../scripts/measure-span/relay/measure.mjs";
import { archiveInputBacking } from "../scripts/measure-span/relay/archive.mjs";
import { sha256 } from "../scripts/measure-span/relay/snapshot.mjs";

const relay = fileURLToPath(new URL("../scripts/measure-span/relay/", import.meta.url));
const historicalRecord = new URL("../demos/cluster/results/span-process-relay-issue-59-2026-12-14.json", import.meta.url);
const digest = "ab".repeat(32);
const originDigest = "cd".repeat(32);
const expected = { hashes: [digest, digest, originDigest], origin: "origin", peer: "peer", producers: 2 };
const root = { provider: { name: "origin" }, argv0: "/bin/sh", exit: { status: 0 } };
const producer = { provider: { name: "peer" }, argv0: "/work/producer.sh", exit: { status: 0 } };
const result = { exitCode: 0, signal: null, stdout: `1 ${digest}\n2 ${digest}\n3 ${originDigest}\n`, stderr: "",
  truncated: { stdout: false, stderr: false }, processes: [root, producer, producer] };

test("archive data and digest commands read distinct sources without a prepared copy", { skip: process.platform !== "linux" && "needs Linux" }, t => {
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

test("archive preflight inspects the real export directory and both source paths", { skip: process.platform !== "linux" && "needs Linux" }, t => {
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
function addStreamLinks([origin, peer], stdout) {
  const output = { stdout, stderr: 3, credit: 0 };
  const credit = { stdout: 0, stderr: 0, credit: stdout + 3 };
  origin.transfers.push({ ...transfer("span-link", "tls", topology.origin.direct, topology.peer.direct), peer: peer.provider.id,
    sent: credit, received: output });
  peer.transfers.push({ ...transfer("span-link", "tls", topology.peer.direct, topology.origin.direct), peer: origin.provider.id,
    sent: { ...output }, received: { ...credit } });
}

const baseReport = { members: [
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
  const report = structuredClone(baseReport);
  report.members[0].provider.id = "SHA256:" + digest;
  report.members[1].provider.id = "SHA256:" + originDigest;
  addStreamLinks(report.members, 120);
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

test("new Span stream samples verify provider endpoints and matching payload and credit bytes", () => {
  const sample = structuredClone(baseReport);
  const [origin, peer] = sample.members;
  origin.provider.id = "SHA256:" + "a".repeat(64);
  peer.provider.id = "SHA256:" + "b".repeat(64);
  const options = { minStdout: 120 };
  assert.throws(() => verifyTopology(topology, observed, sample, options), /Span stream link count/);
  addStreamLinks(sample.members, 120);
  verifyTopology(topology, observed, sample, options);
  assert.throws(() => verifyTopology(topology, observed, sample, { ...options, minStdout: 121 }), /Missing placed stream/);
  peer.transfers.at(-1).received.credit = 0;
  assert.throws(() => verifyTopology(topology, observed, sample, options), /Placed credit byte counts/);
});

test("the relay wrapper waits for its publication before dispatch and retains it until measurement exits", {
  skip: process.platform !== "linux" && "needs Linux",
}, t => {
  const directory = mkdtempSync(join(tmpdir(), "span-relay-launch-"));
  const memory = mkdtempSync("/dev/shm/span-relay-launch-");
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
    rmSync(memory, { recursive: true, force: true });
  });
  for (const id of [1, 2]) writeFileSync(join(memory, `source-${id}.tar`), "");
  const helpers = join(directory, "helpers");
  mkdirSync(helpers);
  const machineId = "0123456789abcdef0123456789abcdef\n";
  writeFileSync(join(helpers, "machine-id.cjs"), `const fs = require("node:fs");
const { readFileSync } = fs;
fs.readFileSync = (path, ...args) => path === "/etc/machine-id"
  ? Buffer.from(${JSON.stringify(machineId)}) : readFileSync(path, ...args);
require("node:module").syncBuiltinESMExports();
`);
  const stub = join(helpers, "stub");
  writeFileSync(stub, `#!/usr/bin/env python3
import json, os, shlex, signal, sys

def log(event):
    with open(os.environ['CALLS'], 'a') as calls:
        calls.write(event + '\\n')

command = os.path.basename(sys.argv[0])
mode = os.environ['MODE']
if command == 'hssh':
    parts = shlex.split(sys.argv[2])
    assert parts[:3] == ['cd', '--', '/srv/test workspace']
    assert parts[parts.index('exec') + 1] == '/opt/custom node'
    if any(part.endswith('snapshot.mjs') for part in parts):
        print(json.dumps({'load': '0', 'availableKiB': 64 * 1024**2, 'diskAvailableGiB': 128}))
    else:
        script = 'scripts/measure-span/relay/publish.mjs'
        args = parts[parts.index(script) + 1:]
        log('origin setup')
        if mode in ('stream', 'memory'):
            preload = os.path.join(os.path.dirname(sys.argv[0]), 'machine-id.cjs')
            os.execv(os.environ['NODE'], [os.environ['NODE'], '--require', preload,
                                         os.path.join(os.environ['RELAY'], 'publish.mjs'), *args])
        name = json.loads(sys.stdin.readline())['name']
        if mode == 'stale':
            name = 'relay-archive-' + '0' * 32
        print(json.dumps({'archiveInput': {'name': name}}), flush=True)
        sys.stdin.read()
        log('publication closed')
elif command == 'timed-pair':
    if mode == 'early':
        log('peer guard waiting')
        with open(os.environ['PAIR_READY'], 'w') as ready:
            ready.write('waiting\\n')
        signal.pause()
    print('HELD', flush=True)
    sys.stdin.read()
else:
    log('caller guard')
    print('HELD', flush=True)
    assert sys.stdin.readline().strip() == 'GO'
    if mode != 'stream':
        proof = json.loads(sys.stdin.readline())
        assert 'FABRIC_RELAY_ARCHIVE=' + proof['name'] in sys.argv[-1]
    log('dispatched')
    if mode == 'failure':
        sys.exit(7)
    print(json.dumps({'snapshot': {}}), flush=True)
    assert set(json.loads(sys.stdin.readline())) == {'origin', 'peer'}
    log('measurement finished')
`, { mode: 0o700 });
  for (const helper of ["hssh", "host-run", "timed-pair"]) symlinkSync(stub, join(helpers, helper));
  const paths = Object.fromEntries(Object.entries(topology).map(([role, host]) =>
    [role, { ...host, ssh: role, tag: "check-1", checkout: "/srv/test workspace", node: "/opt/custom node", interfaces: ["lo"] }]));
  Object.assign(paths.origin, { host: hostname(), machineIdSha256: sha256(machineId), relayInput: memory });
  paths.caller.home = directory;
  const topologyFile = join(directory, "topology.json");
  writeFileSync(topologyFile, JSON.stringify({ ...paths, archiveSha256: [digest, originDigest] }));
  const command = ["node", "scripts/measure-span/relay/measure.mjs", "--topology", topologyFile];
  for (const [mode, cases, expectedCalls, status] of [
    ["stream", ["1,1,16"], ["origin setup", "caller guard", "dispatched", "measurement finished"], 0],
    ["archive", ["archive"], ["origin setup", "caller guard", "dispatched", "measurement finished", "publication closed"], 0],
    ["mixed", ["1,1,16", "archive"], ["origin setup", "caller guard", "dispatched", "measurement finished", "publication closed"], 0],
    ["failure", ["archive"], ["origin setup", "caller guard", "dispatched", "publication closed"], 7],
    ["memory", ["archive"], ["origin setup"], 1],
    ["stale", ["archive"], ["origin setup", "publication closed"], 1],
  ]) {
    const calls = join(directory, mode + ".log");
    const run = spawnSync("python3", [join(relay, "run.py"), "--helper-directory", ".", "--topology", topologyFile,
      "--label", "b2c-test", "--output", join(directory, mode + ".ndjson"), "--", ...command,
      ...cases.flatMap(item => ["--cases=" + item])], { cwd: helpers, encoding: "utf8",
      env: { ...process.env, CALLS: calls, MODE: mode, NODE: process.execPath, RELAY: relay } });
    assert.ifError(run.error);
    assert.equal(run.status, status, `${mode}: ${run.stdout}\n${run.stderr}`);
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), expectedCalls, mode);
    if (mode === "memory") assert.match(run.stderr, /on tmpfs/);
    if (mode === "stale") assert.match(run.stderr, /did not match this invocation/);
  }

  const calls = join(directory, "early.log");
  const early = spawnSync("python3", ["-c", `
import os, subprocess, sys
gate = os.environ['PAIR_READY']
os.mkfifo(gate)
child = subprocess.Popen([sys.executable, *sys.argv[1:]])
with open(gate) as ready:
    assert ready.read() == 'waiting\\n'
child.terminate()
sys.exit(child.wait())
`, join(relay, "run.py"), "--helper-directory", ".", "--topology", topologyFile,
    "--label", "b2c-test", "--output", join(directory, "early.ndjson"), "--", ...command, "--cases=archive"], {
    cwd: helpers, encoding: "utf8",
    env: { ...process.env, CALLS: calls, MODE: "early", PAIR_READY: join(directory, "pair-ready"), NODE: process.execPath, RELAY: relay },
  });
  assert.ifError(early.error);
  assert.equal(early.status, 130, early.stderr);
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"),
    ["origin setup", "caller guard", "peer guard waiting", "publication closed"]);

  const env = { ...process.env };
  delete env.FABRIC_RELAY_ARCHIVE;
  for (const args of [["--cases=archive"], ["--cases=1,1,16", "--cases=archive"]]) {
    const direct = spawnSync(process.execPath, [join(relay, "measure.mjs"), ...command.slice(2), ...args],
      { cwd: directory, env, encoding: "utf8" });
    assert.ifError(direct.error);
    assert.equal(direct.status, 1);
    assert.match(direct.stderr, /requires an origin publication from run.py/);
    assert.equal(direct.stdout, "");
  }
});

test("separate-caller samples must match their Span receipt and archive publication evidence", () => {
  const name = "relay-archive-" + "ab".repeat(16);
  const owner = "SHA256:" + digest;
  const provider = "SHA256:" + originDigest;
  const directory = { path: "/data/input", mount: "/", device: "/dev/disk", filesystem: "ext4" };
  const archiveSha256 = [digest, originDigest];
  const archiveInput = { name, exporter: owner, mode: "ro", input: "input", host: topology.origin.host,
    machineIdSha256: topology.origin.machineIdSha256, directory, sources: archiveSha256.map((sha256, index) =>
      ({ ...directory, id: index + 1, path: directory.path + "/source-" + (index + 1) + ".tar", sha256 })) };
  const hosts = Object.fromEntries(Object.entries(observed).map(([role, host]) =>
    [role, { ...host, load: "0", interfaces: { eno1: { rx_bytes: 0, tx_bytes: 0 } } }]));
  const selected = Object.fromEntries(Object.entries(topology).map(([role, host]) => [role, { ...host, interfaces: ["eno1"] }]));
  const recorded = JSON.parse(readFileSync(historicalRecord));
  const workMount = recorded.distinctArchiveShards.receipts[0].report.members[0].mounts.find(mount => mount.at === "/work");
  assert.ok(workMount.coherent);
  const alternatePeer = "SHA256:" + "ef".repeat(32);
  const gzip = ["12".repeat(32), "34".repeat(32)];
  const record = {
    runs: [], sessions: [], distinctArchiveShards: { runs: [], sessions: [] }, tuning: { runs: [] },
    separateCaller: {
      topology: { ...selected, origin: { ...selected.origin, relayInput: "input" }, archiveSha256 },
      setup: { streamPath: "provider-tls", archiveInput, cpus: 4, hashes: { "manifest.json": digest } },
      runs: [], sessions: [], receipts: [],
    },
  };
  for (let round = 0; round < 5; round++) {
    const active = "compute-lan/" + round;
    const ids = [owner, round === 1 ? alternatePeer : provider];
    const members = structuredClone(baseReport.members).map((member, index) => ({ ...member,
      provider: { ...member.provider, id: ids[index] }, mounts: [{ ...workMount, export: name }],
      backend: { hypervisor: "kvm", nativeLinuxImage: digest }, onlineCpus: 4 }));
    addStreamLinks(members, 42);
    const processes = [root, producer].map((process, index) => ({ ...process, provider: { ...members[index].provider } }));
    const archivePreparation = { ...result, processes: structuredClone(processes), stdout: archiveSha256.map((source, index) =>
      `${index + 1} ${source} ${gzip[index]} ${index + 42}\n`).join("") };
    const archive = verifyArchivePreparation(archivePreparation, archiveSha256);
    record.separateCaller.sessions.push({ active, startup: hosts, bootIds: [randomUUID(), randomUUID()] });
    record.separateCaller.receipts.push({ active, report: { members }, archivePreparation });
    for (const mode of round % 2 ? ["digest", "relay"] : ["relay", "digest"]) {
      record.separateCaller.runs.push({ kind: "archive", mode, round, producers: 1, bytes: 0, block: 0, payloadBytes: 42, archive,
        ms: 1, cpuUs: { user: 1, system: 1 }, callerThreadUs: { user: 1, system: 1 }, before: hosts, after: hosts,
        result: { ...result, processes, stdout: `1 ${gzip[0]}\n2 ${gzip[1]}\n` } });
    }
  }
  Object.assign(record, summarizeRecord(record));
  assert.equal(verifyRecord(record).checks.successfulRemoteProducers, 10);
  for (const [mutate, message] of [
    [saved => delete saved.setup.streamPath, /stream path/i],
    [saved => { saved.setup.streamPath = "unknown"; }, /stream path/i],
    [saved => saved.receipts[0].report.members[1].transfers.pop(), /Span stream link count/],
    [saved => delete saved.setup.archiveInput, /requires a live origin publication/],
    [saved => { saved.setup.archiveInput.exporter = provider; }, /owner differs/],
    [saved => { saved.setup.archiveInput.machineIdSha256 = digest; }, /input machine ID/],
    [saved => { saved.setup.archiveInput.sources[0].filesystem = "tmpfs"; }, /local disk/],
    [saved => { saved.setup.archiveInput.sources[0].sha256 = originDigest; }, /distinct archive source digests/],
    [saved => { saved.receipts[0].report.members[1].mounts[0].export = "relay-input"; }, /different archive publication/],
    [saved => delete saved.receipts[0].report.members[1].mounts[0].coherent, /different archive publication/],
    [saved => delete saved.receipts[0].archivePreparation, /missing archive preparation/i],
    [saved => {
      const proof = saved.receipts[0].archivePreparation;
      proof.stdout = proof.stdout.replace(" 42\n", " 0\n");
    }, /malformed archive proof/i],
    [saved => {
      const { report, archivePreparation } = saved.receipts[0];
      archivePreparation.processes[1].provider = report.members[0].provider;
    }, /placed producers/],
    [saved => { saved.runs[0].archive[1].output = digest; }, /differs from guest preparation/],
    [saved => { saved.runs[0].result.stdout = `1 ${gzip[0]}\n2 ${digest}\n`; }, /retained samples failed verification/i],
  ]) {
    const changed = structuredClone(record);
    mutate(changed.separateCaller);
    assert.throws(() => verifyRecord(changed), message);
  }

  const bytes = 1024 * 1024;
  const streamOutput = [1, 2].map(id => {
    const payload = Buffer.concat([Buffer.from(`relay-check:${id}\n`), Buffer.alloc(bytes)]);
    return `${id} ${sha256(payload)}\n`;
  }).join("");
  for (const mixed of [false, true]) {
    const series = structuredClone(record);
    const saved = series.separateCaller;
    const streams = saved.runs.map(({ archive, ...run }) => ({ ...run, kind: "stream", bytes, block: 256 * 1024,
      payloadBytes: bytes + Buffer.byteLength("relay-check:1\n"), result: { ...structuredClone(run.result), stdout: streamOutput } }));
    if (!mixed) {
      delete saved.setup.archiveInput;
      for (const receipt of saved.receipts) delete receipt.archivePreparation;
    }
    saved.runs = mixed ? [...saved.runs, ...streams] : streams;
    const payload = streams[0].payloadBytes + (mixed ? 42 : 0);
    for (const { report } of saved.receipts) {
      const [origin, peer] = report.members.map(member => member.transfers.at(-1));
      origin.received.stdout = peer.sent.stdout = payload;
      origin.sent.credit = peer.received.credit = payload + 3;
    }
    Object.assign(series, summarizeRecord(series));
    assert.equal(verifyRecord(series).checks.successfulRemoteProducers, mixed ? 20 : 10);

    for (const [mutate, message] of [
      [(_, receipt) => {
        const [origin, peer] = receipt.report.members.map(member => member.transfers.at(-1));
        origin.received.stdout = peer.sent.stdout = payload - 1;
      }, /Missing placed stream/],
      [(_, receipt) => {
        const [origin, peer] = receipt.report.members.map(member => member.transfers.at(-1));
        origin.sent.credit = peer.received.credit = payload - 1;
      }, /Missing placed stream/],
      [stream => { stream.result.processes[1].provider.id = "SHA256:" + "ff".repeat(32); }, /retained samples failed verification/i],
      [stream => { stream.result.processes[0].provider.id = provider; }, /retained samples failed verification/i],
      [stream => { delete stream.result.processes[1].provider.id; }, /retained samples failed verification/i],
      [stream => { stream.result.processes[1].provider.id = alternatePeer; }, /retained samples failed verification/i],
      [(stream, receipt) => {
        delete stream.result.processes[1].provider.id;
        delete receipt.report.members[1].provider.id;
      }, /valid provider ID/],
      [(stream, receipt) => {
        stream.result.processes[1].provider.id = "invalid";
        receipt.report.members[1].provider.id = "invalid";
      }, /valid provider ID/],
      [(stream, receipt) => {
        stream.result.processes[1].provider.id = owner;
        receipt.report.members[1].provider.id = owner;
      }, /distinct provider IDs/],
    ]) {
      const changed = structuredClone(series);
      const stream = changed.separateCaller.runs.find(run => run.kind === "stream" && run.round === 0);
      mutate(stream, changed.separateCaller.receipts[0]);
      assert.throws(() => verifyRecord(changed), message);
    }
  }
});

test("the issue 59 record regenerates its summaries and excludes unverifiable tuning trials", () => {
  const record = JSON.parse(readFileSync(historicalRecord));
  const derived = verifyRecord(record);
  assert.equal(derived.checks.excludedTuningSamples, record.tuning.runs.length);
  assert.equal(derived.checks.failedSamples, 0);
  assert.equal(derived.identicalArchiveSummary.length, 2);
  assert.ok(derived.summary.every(entry => entry.kind !== "archive" || !("relayedMiBPerSecond" in entry)));
  record.summary[0].pairs++;
  assert.throws(() => verifyRecord(record), /summary differs/);
});
