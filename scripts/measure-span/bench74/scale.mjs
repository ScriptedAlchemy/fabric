// Run one arm on enrolled native KVM providers inside the measurement window.
// Generate inputs with: node scale.mjs manifest [short|long] > expected.json
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const sha256 = data => createHash("sha256").update(data).digest("hex");
const worker = `
export FABRIC_SPAN=local
set -o pipefail
read -r boot < /proc/sys/kernel/random/boot_id
digest=$( { printf '%s\\n' "$1"; head -c "$2" /dev/zero; } | sha256sum)
printf '%s %s %s\\n' "$1" "$boot" "\${digest%% *}"
`;
const command = `
unset FABRIC_SPAN
job=1
pids=
failed=0
while [ "$job" -le "$1" ]; do
  /bin/sh -ec "$3" span-hash-worker "$job" "$2" </dev/null &
  pids="$pids $!"
  job=$((job + 1))
done
for pid in $pids; do wait "$pid" || failed=1; done
exit "$failed"
`;

const [, , arm, directory, origin, peer, localIp, peerIp, imageDigest, manifestPath, profile = "short"] = process.argv;
const workload = arm === "manifest" ? directory ?? "short" : profile;
assert.ok(workload === "short" || workload === "long", "Expected the short or long workload");
const long = workload === "long";
const batchJobs = long ? 80 : 100;
const jobs = arm === "solo" ? 1 : batchJobs;
const jobMiB = long ? 1024 : 256;
const phases = arm === "solo" ? ["first"] : long ? ["steady"] : ["first", "steady"];
if (arm === "manifest") {
  const zeros = Buffer.alloc(2 ** 20);
  const digests = Array.from({ length: jobs }, (_, index) => {
    const hash = createHash("sha256").update(`${index + 1}\n`);
    for (let block = 0; block < jobMiB; block++) hash.update(zeros);
    return hash.digest("hex");
  });
  console.log(JSON.stringify({ jobs, jobMiB, digests }));
  process.exit(0);
}

assert.ok(arm === "solo" || arm === "one" || arm === "span", "Expected solo, one or span");
assert.ok(directory && origin && peer && localIp && peerIp && imageDigest && manifestPath,
  "Pass arm directory origin peer local-ip peer-ip image-manifest-sha256 expected.json");
const expected = JSON.parse(await readFile(manifestPath, "utf8"));
assert.equal(expected.jobs, batchJobs);
assert.equal(expected.jobMiB, jobMiB);
assert.equal(expected.digests.length, batchJobs);
assert.ok(expected.digests.every(digest => /^[0-9a-f]{64}$/.test(digest)));
const expectedDigests = expected.digests.slice(0, jobs);
const { openSpan } = await import("../../../packages/cli/src/span-open.ts");
const providers = arm === "span" ? [origin, peer] : [origin];
const diagnostic = Object.fromEntries(providers.map(provider => [provider, ""]));
const controller = new AbortController();
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
  process.once(signal, () => controller.abort(new Error(signal)));
}
const result = {
  arm, workload: { jobs, jobMiB, expectedSha256: sha256(expectedDigests.join("\n")) },
  providers, cpusPerMember: 20, memoryMiBPerMember: 4096,
  phases: {},
};
const save = () => writeFile(join(directory, "result.json"), JSON.stringify(result, null, 2) + "\n");
let session;
try {
  const opening = performance.now();
  session = await openSpan({ providers, origin, cpus: 20, memoryMiB: 4096, backend: "native-vm",
    deadlineMs: 90_000, signal: controller.signal, onDiagnostic: ({ name }, text) => diagnostic[name] += text });
  result.openMs = performance.now() - opening;
  await save();

  if (long && arm !== "solo") {
    // One small command checks both live guests and lets Span observe transport setup before the CPU burst.
    const bootId = 'read -r boot < /proc/sys/kernel/random/boot_id; printf "%s\\n" "$boot"';
    const started = performance.now();
    const warm = await session.run("/bin/sh", ["-ec", `${bootId}\nFABRIC_SPAN=remote /bin/sh -ec "$1" </dev/null`, "warm", bootId],
      { signal: AbortSignal.timeout(30_000) });
    result.warmup = { ms: performance.now() - started, bootIds: warm.stdout.trim().split("\n"),
      exitCode: warm.exitCode, processes: warm.processes };
    assert.equal(warm.exitCode, 0, warm.error ?? warm.stderr);
  }

  // Pass the worker source as an argument to avoid reinterpreting its shell syntax in the root.
  for (const phase of phases) {
    const started = performance.now();
    const invocation = await session.run("/bin/sh",
      ["-ec", command, "span-hash", String(jobs), String(jobMiB * 2 ** 20), worker],
      { signal: AbortSignal.timeout(180_000), ...(long && { env: { FABRIC_SPAN_COST: "cpu:5s" } }) });
    result.phases[phase] = { workMs: performance.now() - started,
      exitCode: invocation.exitCode, signal: invocation.signal, error: invocation.error,
      truncated: invocation.truncated, processes: invocation.processes };
    await writeFile(join(directory, `${phase}.out`), invocation.stdout);
    await writeFile(join(directory, `${phase}.err`), invocation.stderr);
    await save();
  }
} catch (error) {
  result.error = error.message;
} finally {
  if (session) {
    const closing = performance.now();
    try {
      const report = await session.close();
      result.closeMs = performance.now() - closing;
      result.members = report.members;
      const problem = report.error ?? report.members.find(member => member.warning)?.warning;
      if (problem) result.error ??= problem;
    } catch (error) {
      result.error ??= error.message;
    }
  }
  result.diagnostics = diagnostic;
  await save();
}

try {
  assert.equal(result.error, undefined);
  assert.deepEqual(result.members.map(member => member.provider.name).sort(), [...providers].sort());
  result.bootIds = {};
  for (const member of result.members) {
    const { name } = member.provider;
    assert.equal(member.onlineCpus, 20, name);
    assert.equal(member.backend?.kind, "native-vm", name);
    assert.equal(member.backend?.hypervisor, "kvm", name);
    assert.equal(member.backend?.nativeLinuxImage, imageDigest, name);
    if (name === peer) {
      assert.ok(member.transfers.some(transfer => transfer.kind === "job" &&
        transfer.links.some(link => link.sender === localIp && link.receiver === peerIp)),
      "The peer guest receipt must show the direct cable endpoints");
    }
    const matches = [...diagnostic[name].matchAll(/^fabric-span: boot-id=([0-9a-f-]{36})$/gm)];
    assert.equal(matches.length, 1, `Expected one boot ID for ${name}`);
    result.bootIds[name] = matches[0][1];
  }
  assert.equal(new Set(Object.values(result.bootIds)).size, providers.length);
  if (result.warmup) assert.deepEqual(result.warmup.bootIds, [result.bootIds[origin], result.bootIds[providers.at(-1)]]);
  const providerByBoot = new Map(Object.entries(result.bootIds).map(([provider, boot]) => [boot, provider]));
  for (const phase of phases) {
    const observed = result.phases[phase];
    try {
      const lines = (await readFile(join(directory, `${phase}.out`), "utf8")).trim().split("\n");
      const output = new Map();
      observed.workerProcessesByMember = Object.fromEntries(providers.map(provider => [provider, 0]));
      for (const line of lines) {
        const match = /^(\d+) ([0-9a-f-]{36}) ([0-9a-f]{64})$/.exec(line);
        assert.ok(match, `Malformed worker output ${line}`);
        const [, index, boot, digest] = match;
        const provider = providerByBoot.get(boot);
        assert.ok(provider, `Unexpected worker boot ID ${boot}`);
        assert.ok(!output.has(Number(index)), `Duplicate worker ${index}`);
        output.set(Number(index), digest);
        observed.workerProcessesByMember[provider]++;
      }
      observed.outputCount = output.size;
      assert.deepEqual(observed.truncated, { stdout: false, stderr: false });
      assert.equal(observed.exitCode, 0, observed.error);
      assert.equal(output.size, jobs);
      const digests = Array.from({ length: jobs }, (_, index) => output.get(index + 1));
      assert.deepEqual(digests, expectedDigests);
      observed.verifiedOutputs = digests.length;
      observed.outputSha256 = sha256(digests.join("\n"));
      const roots = observed.processes.filter(process => process.provider.name === origin);
      assert.equal(roots.length, 1, "Expected exactly one origin root record");
      assert.equal(roots[0].exit.status, 0);
      const remote = observed.processes.filter(process => process.provider.name === peer);
      assert.equal(observed.processes.length, roots.length + remote.length);
      assert.equal(remote.length, observed.workerProcessesByMember[peer] ?? 0,
        "Peer process receipts must match the peer workers' outputs");
      assert.ok(remote.every(process => process.argv0 === "/bin/sh" && process.exit.status === 0));
      if (arm === "span") assert.ok(remote.length > 0 && observed.workerProcessesByMember[origin] > 0,
        "Expected work on both members");
    } catch (error) {
      observed.failure = error.message;
    }
  }
  assert.ok(Object.values(result.phases).every(phase => !phase.failure), "One or more command phases failed verification");
} catch (error) {
  result.error ??= error.message;
} finally {
  await save();
}
if (result.error) process.exitCode = 1;
