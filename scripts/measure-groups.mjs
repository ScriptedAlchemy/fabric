import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { createGunzip, createZstdDecompress } from "node:zlib";
import { compressionScript, assembleCompression, createCompressionPipeline } from "./group-compression.mjs";
import { placeGroups } from "./group-placement.mjs";
import { hash } from "../packages/bench/src/derive.ts";
import { readMixObservation } from "../packages/bench/src/span-mix.ts";
import { realDecoders, realExpected, realJobs, realProbeSamples, realScripts, stageBuildKernel } from "../packages/bench/src/span-mix-real.ts";

const bundledCli = fileURLToPath(new URL("../packages/cli/dist/cli/main.mjs", import.meta.url));
const usage = "Usage: node scripts/measure-groups.mjs --image REF --out NEW_DIR --provider NAME [--provider NAME [--compare [--rounds N]]] [--shared-scratch | --workspace DIR [--incremental]] [--compression-parts N [--pipeline] [--work-stealing]] [--history RESULT.json ...]";
const originJobs = new Set(["pigz", "gzip", "c-build", "browser", "install", "probe"]);
const phases = ["setup", "work", "end"];
const statsFiles = ["boot-id", "clock-ticks", ...phases.map(phase => `stats-${phase}`)];
const timingFiles = ["setup", "start", "result"];

function groupCommand(id, sharedScratch, workspace, override) {
  const { setup: original = "", body } = realScripts[id];
  const setup = workspace && (id === "project-build" || id === "project-test")
    ? `cd /workspace/project\n${id === "project-build" ? stageBuildKernel : ""}`
    : original;
  const work = id === "probe"
    ? `/opt/span/mix-work probe ${realProbeSamples} "$out/samples" "" > "$out/deadlines.txt"`
    : override ?? body;
  const scratchPattern = sharedScratch ? '"$out/.scratch.XXXXXXXX"' : "/tmp/fabric-groups.XXXXXXXX";
  return ["/bin/sh", "-c", `set -eu
unset FABRIC_SPAN
export FABRIC_SPAN_MIX_JOB=${id}
out=/out
snapshot() {
  cat /proc/stat /proc/meminfo > "$out/stats-$1"
}
cat /proc/sys/kernel/random/boot_id > "$out/boot-id"
getconf CLK_TCK > "$out/clock-ticks"
read -r setup_start _ </proc/uptime
printf '%s\\n' "$setup_start" > "$out/setup"
snapshot setup
scratch=$(mktemp -d ${scratchPattern})
trap 'rm -rf -- "$scratch"' 0
set +e
(
  set -e
${setup}
  snapshot work
  read -r start _ </proc/uptime
  printf '%s %s\\n' "$setup_start" "$start" > "$out/start"
${work}
)
status=$?
set -e
read -r end _ </proc/uptime
printf '%s %s\\n' "$end" "$status" > "$out/result"
snapshot end
rm -rf -- "$scratch"
trap - 0
exit "$status"`];
}

export function createGroupsFixture(providers, sharedScratch = false, workspace, compressionParts = 1, history = []) {
  if (!Number.isInteger(compressionParts) || compressionParts < 1 || compressionParts > 16) throw new Error("Expected 1 to 16 compression parts.");
  if (workspace !== undefined && (!workspace.trim() || sharedScratch)) throw new Error(usage);
  if (providers.length < 1 || providers.length > 2 || providers.some(name => !name.trim()) ||
      new Set(providers).size !== providers.length) {
    throw new Error("Pass one or two distinct --provider names.");
  }
  const deadlines = Array.from({ length: realProbeSamples }, (_, index) => `${(index + 1) * 50}\n`).join("");
  const expected = new Map([...realExpected, ["probe/deadlines.txt", hash(deadlines)]]);
  const [origin, peer = origin] = providers;
  const groups = realJobs.map(({ id, cpus, memoryMiB }) => {
    const outputs = [...expected].flatMap(([key, sha256]) => key.startsWith(id + "/")
      ? [{ path: key.slice(id.length + 1), ...(!realDecoders.has(key) && { sha256 }) }] : []);
    outputs.push(...[...timingFiles, ...statsFiles].map(path => ({ path })));
    if (id === "probe") outputs.push({ path: "samples" });
    return { id, command: groupCommand(id, sharedScratch, workspace), cpus, memoryMiB: id === "gzip" ? 2048 : memoryMiB,
      provider: originJobs.has(id) ? origin : peer, outputs };
  });
  const parts = [];
  const jobs = groups.flatMap(group => {
    if (compressionParts === 1 || !["pigz", "gzip"].includes(group.id)) return [group];
    return Array.from({ length: compressionParts }, (_, index) => {
      const id = group.id + "-" + index;
      parts.push({ id, job: group.id, index, count: compressionParts });
      const body = compressionScript(group.id, index, compressionParts, group.cpus);
      return { ...group, id, memoryMiB: 2048, command: groupCommand(group.id, sharedScratch, workspace, body) };
    });
  });
  const plan = { groups: parts.length || history.length ? placeGroups(jobs, providers, history) : jobs };
  return { plan, expected, decoders: realDecoders, parts };
}

async function fileHashes(file, decode, signal) {
  const sha256 = createHash("sha256");
  const stream = createReadStream(file, { signal, highWaterMark: 1 << 20 });
  if (!decode) {
    for await (const chunk of stream) sha256.update(chunk);
    return { sha256: sha256.digest("hex") };
  }
  const decoded = createHash("sha256");
  await pipeline(stream, async function* (chunks) {
    for await (const chunk of chunks) {
      sha256.update(chunk);
      yield chunk;
    }
  }, decode === "gzip" ? createGunzip({ chunkSize: 1 << 20 }) : createZstdDecompress({ chunkSize: 1 << 20 }), async chunks => {
    for await (const chunk of chunks) decoded.update(chunk);
  });
  return { sha256: sha256.digest("hex"), decodedSha256: decoded.digest("hex") };
}

function archiveHashes(file, decode, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { file, decode } });
    const abort = () => { void worker.terminate(); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason ?? new Error("Archive verifier exited without a digest"));
    });
  });
}

const cpuFields = ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal", "guest", "guestNice"];

async function readGuestStats(directory) {
  const [boot, clock, ...snapshots] = await Promise.all(statsFiles.map(name => readFile(join(directory, name), "utf8")));
  const bootId = boot.trim();
  const clockTicksPerSecond = Number(clock);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(bootId) ||
      !Number.isSafeInteger(clockTicksPerSecond) || clockTicksPerSecond <= 0) {
    throw new Error("Invalid guest boot ID or clock tick rate");
  }
  const readings = snapshots.map(text => {
    const [cpu, ...fields] = text.split("\n", 1)[0].trim().split(/\s+/);
    const ticks = fields.map(Number);
    const memoryKiB = Object.fromEntries(Array.from(text.matchAll(/^([A-Za-z_()]+):\s+(\d+) kB$/gm),
      ([, name, value]) => [name, Number(value)]));
    if (cpu !== "cpu" || ticks.length !== cpuFields.length || !ticks.every(n => Number.isSafeInteger(n) && n >= 0) ||
        !(memoryKiB.MemTotal > 0) || !Number.isSafeInteger(memoryKiB.MemAvailable) || !Number.isSafeInteger(memoryKiB.Shmem)) {
      throw new Error("Invalid /proc/stat or /proc/meminfo snapshot");
    }
    const cpuTicks = Object.fromEntries(cpuFields.map((key, index) => [key, ticks[index]]));
    // Linux includes guest and guest_nice in user and nice. Count them once.
    const busyTicks = cpuTicks.user + cpuTicks.nice + cpuTicks.system + cpuTicks.irq + cpuTicks.softirq;
    const onlineCpus = Array.from(text.matchAll(/^cpu\d+\s/gm)).length;
    return { cpuTicks, busyTicks, onlineCpus, memoryKiB };
  });
  const [setup, work, end] = readings;
  if (setup.busyTicks > work.busyTicks || work.busyTicks > end.busyTicks) throw new Error("Guest CPU counters went backwards");
  return { bootId, clockTicksPerSecond, setup, work, end,
    setupCpuSeconds: (work.busyTicks - setup.busyTicks) / clockTicksPerSecond,
    workCpuSeconds: (end.busyTicks - work.busyTicks) / clockTicksPerSecond };
}

async function verifyOutputs(output, { plan, expected, decoders }, receipts, errors, signal, early) {
  const groups = [];
  const bootIds = new Set();
  const directoryInfo = await lstat(output).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!directoryInfo?.isDirectory()) {
    errors.push("Missing or invalid CLI output directory");
    return groups;
  }
  await Promise.all(plan.groups.map(async group => {
    signal?.throwIfAborted();
    const { id } = group;
    const directory = join(output, id);
    const reported = receipts.get(id)?.outputs;
    const reportedHashes = new Map(Array.isArray(reported) ? reported.map(item => [item?.path, item?.sha256]) : []);
    const evidence = { id, outputs: [], observation: null, guest: null };
    groups.push(evidence);
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error("Expected a real output directory");
      const entries = new Map((await readdir(directory, { withFileTypes: true })).map(entry => [entry.name, entry]));
      const paths = new Set(group.outputs.map(item => item.path));
      for (const name of entries.keys()) if (!paths.has(name)) errors.push(`Unexpected output ${id}/${name}`);
      await Promise.all(group.outputs.map(async ({ path }) => {
        const key = `${id}/${path}`;
        if (!entries.get(path)?.isFile()) {
          errors.push(`Missing or nonregular output ${key}`);
          return;
        }
        try {
          const decode = decoders.get(key);
          const hashes = early?.get(key) ?? await (decode ? archiveHashes : fileHashes)(join(directory, path), decode, signal);
          const expectedSha256 = expected.get(key);
          evidence.outputs.push({ path, ...hashes, expectedSha256 });
          if (expectedSha256 !== undefined && (hashes.decodedSha256 ?? hashes.sha256) !== expectedSha256) {
            errors.push(`SHA-256 mismatch for ${key}`);
          }
          if (reportedHashes.get(path) !== hashes.sha256) errors.push(`CLI and owner output digests differ for ${key}`);
        } catch (error) {
          errors.push(`Could not verify ${key}: ${error.message}`);
        }
      }));
      evidence.outputs.sort((a, b) => a.path.localeCompare(b.path));
      const observationFiles = [...timingFiles, ...(id === "probe" ? ["samples"] : [])];
      if (observationFiles.every(path => entries.get(path)?.isFile()) && !entries.has("stderr") && !entries.has("stdout")) {
        const { exporterTimeline, ...observation } = await readMixObservation(output, id, "real", false);
        const [start, result] = await Promise.all(["start", "result"].map(name => readFile(join(directory, name), "utf8")));
        const [setup, work] = start.trim().split(" ").map(Number);
        const [end] = result.trim().split(" ").map(Number);
        evidence.observation = { ...observation, guestUptimeSeconds: observation.error ? null : { setup, work, end },
          outputFileMtimeMs: exporterTimeline };
        if (observation.error) errors.push(`${id}: ${observation.error}`);
        if (observation.setupMs !== null && observation.setupMs < 0) errors.push(`${id}: setup clock went backwards`);
      }
      if (statsFiles.every(path => entries.get(path)?.isFile())) {
        evidence.guest = await readGuestStats(directory);
        if (bootIds.has(evidence.guest.bootId)) errors.push(`Repeated guest boot ID for ${id}`);
        bootIds.add(evidence.guest.bootId);
      }
    } catch (error) {
      errors.push(`${id}: ${error.message}`);
    }
  }));
  return groups;
}

function checkReceipts(receipts, plan, errors) {
  if (!Array.isArray(receipts?.groups)) {
    errors.push("Missing Groups CLI receipts");
    return new Map();
  }
  if (receipts.error) errors.push(`Groups CLI: ${receipts.error}`);
  if (receipts.published !== true) errors.push("Groups CLI did not publish its outputs");
  const actual = new Map(receipts.groups.map(group => [group?.id, group]));
  if (actual.size !== plan.groups.length || receipts.groups.length !== plan.groups.length) {
    errors.push("Expected one CLI receipt per group");
  }
  const roots = new Set();
  const providerIds = new Map();
  for (const { id, provider, cpus } of plan.groups) {
    const group = actual.get(id);
    const name = typeof group?.provider === "string" ? group.provider : group?.provider?.name;
    if (provider ? name !== provider : !plan.providers?.includes(name)) errors.push(`${id}: expected provider ${provider}, received ${name ?? "no provider"}`);
    if (group?.error) errors.push(`${id}: ${group.error}`);
    else if (group?.outcome?.status !== "done" || group.outcome.exitCode !== 0) {
      errors.push(`${id}: CLI receipt reports an unsuccessful guest outcome`);
    }
    const receipt = group?.outcome?.receipt;
    if (receipt?.kind !== "guest" || receipt.backend?.kind !== "native-vm" ||
        receipt.placement?.onlineCpus !== cpus || !receipt.provider?.id || receipt.provider.name !== name ||
        receipt.provider.id !== group.provider?.id || !/^[a-f0-9]{64}$/.test(receipt.root?.sha256 ?? "")) {
      errors.push(`${id}: missing or mismatched native guest receipt`);
      continue;
    }
    roots.add(receipt.root.sha256);
    if (providerIds.has(name) && providerIds.get(name) !== receipt.provider.id) {
      errors.push(`${id}: provider identity changed`);
    }
    providerIds.set(name, receipt.provider.id);
  }
  if (roots.size !== 1) errors.push("Expected one immutable root across the run");
  if (new Set(providerIds.values()).size !== providerIds.size) errors.push("Provider names resolve to the same provider");
  for (const name of plan.providers ?? []) if (!providerIds.has(name)) errors.push("No work ran on " + name);
  return actual;
}

async function startVerification(fixture, destination, signal) {
  const { parts, expected, decoders } = fixture;
  const assembly = await createCompressionPipeline({ parts, destination, expected, signal });
  const ids = new Set(parts.map(part => part.id));
  const seen = new Set();
  const hashes = new Map();
  const pending = [];
  let failure;
  async function consume({ id, directory, outputs }) {
    if (seen.has(id)) throw new Error("Duplicate group " + id);
    seen.add(id);
    if (ids.has(id)) {
      await assembly.accept(id, directory, outputs);
      for (const { path, sha256 } of outputs) {
        if (path.endsWith(".gz")) hashes.set(id + "/" + path, { sha256 });
      }
    } else {
      for (const { path, sha256 } of outputs) {
        const key = id + "/" + path;
        if (!decoders.has(key)) continue;
        const proof = await archiveHashes(join(directory, path), decoders.get(key), signal);
        if (proof.sha256 !== sha256 || proof.decodedSha256 !== expected.get(key)) throw new Error("Invalid archive " + key);
        hashes.set(key, proof);
      }
    }
  }
  return {
    hashes,
    ready(message) {
      pending.push(consume(message).catch(error => { failure ??= error; }));
    },
    async drain() {
      if (fixture.plan.groups.some(group => !seen.has(group.id))) throw new Error("Missing group notification");
      await Promise.all(pending);
      if (failure) throw failure;
      await assembly.verify();
    },
    finish: assembly.finish,
    async close() {
      await assembly.abort();
      await Promise.all(pending);
    },
  };
}

async function runCli([program, ...argv], stdio, signal, verifier) {
  return new Promise(resolveResult => {
    const child = spawn(program, argv, { stdio: verifier ? [...stdio, "ipc"] : stdio, signal });
    let error, draining = false;
    function fail(failure) {
      if (error) return;
      error = failure.message;
      if (child.connected) child.send("failed", () => {});
    }
    child.on("error", fail);
    if (verifier) child.on("message", message => {
      if (draining) return fail(new Error("Unexpected message after verification"));
      if (message?.type === "group-ready") return verifier.ready(message);
      if (message?.type !== "groups-ready") return fail(new Error("Unexpected Groups message"));
      draining = true;
      verifier.drain().then(() => {
        if (child.connected) child.send("verified", err => { if (err) fail(err); });
      }).catch(fail);
    });
    child.once("close", (code, signal) => resolveResult({ code, signal, error }));
  });
}

async function readHistory({ image, sharedScratch = false, workspace, incremental = false, compressionParts = 1, history = [] }) {
  if (incremental && !workspace) throw new Error(usage);
  const scratch = sharedScratch ? "shared-export" : "guest-private";
  return Promise.all(history.map(async path => {
    const run = JSON.parse(await readFile(path, "utf8"));
    if (run?.ok !== true || !Array.isArray(run.errors) || run.errors.length !== 0 || run.image !== image || run.scratch !== scratch ||
        (run.incremental ?? false) !== incremental || run.workspace !== (workspace ? resolve(workspace) : undefined) || run.receipts?.published !== true ||
        (run.compressionParts ?? 1) !== compressionParts || !Array.isArray(run.groups)) {
      throw new Error("Incompatible Groups history: " + path);
    }
    return run;
  }));
}

function prepareFixture({ providers, pipeline: stream = false, workStealing = false }, fixture, samples) {
  if ((stream || workStealing) && !fixture.parts?.length) throw new Error(usage);
  if (workStealing) {
    const parts = new Map(fixture.parts.map(part => [part.id, part]));
    const groups = fixture.plan.groups.map(group => {
      if (!parts.has(group.id)) return group;
      const { provider, ...job } = group;
      return job;
    });
    const ordered = groups.filter(group => parts.has(group.id)).sort((a, b) => parts.get(a.id).index - parts.get(b.id).index);
    let next = 0;
    fixture = { ...fixture, plan: { providers, groups: groups.map(group => parts.has(group.id) ? ordered[next++] : group) } };
  }
  for (const sample of samples) {
    const ids = new Set(sample.groups.map(group => group?.id));
    if (ids.size !== sample.groups.length || ids.size !== fixture.plan.groups.length ||
        fixture.plan.groups.some(group => !ids.has(group.id))) throw new Error("History jobs differ from the plan");
    const errors = [];
    const prior = new Map(sample.receipts.groups?.map(group => [group.id, group.provider?.name]));
    checkReceipts(sample.receipts, { groups: fixture.plan.groups.map(group => ({ ...group, provider: prior.get(group.id) })) }, errors);
    if (errors.length) throw new Error("Invalid history receipts: " + errors.join(", "));
  }
  return fixture;
}

export async function measureGroups(options, { cli, signal, fixture } = {}) {
  const { providers, sharedScratch, workspace, compressionParts } = options;
  const samples = await readHistory(options);
  fixture ??= createGroupsFixture(providers, sharedScratch, workspace, compressionParts, samples);
  return runGroups(options, { cli, signal, fixture: prepareFixture(options, fixture, samples), samples });
}

async function runGroups({ image, out, providers, sharedScratch = false, workspace, incremental = false, compressionParts = 1, history = [], pipeline: stream = false, workStealing = false },
  { cli = bundledCli, signal, fixture, samples }) {
  const scratch = sharedScratch ? "shared-export" : "guest-private";
  const directory = resolve(out);
  await mkdir(directory);
  const planPath = join(directory, "plan.json");
  const output = join(directory, "outputs");
  const stdoutPath = join(directory, "cli.stdout");
  const command = [process.execPath, cli, "groups", planPath, "--image", image, "--out", output, "--deadline", "12m", "--json"];
  if (workspace) command.push("--workspace", resolve(workspace));
  if (stream) command.push("--verify-ipc");
  if (incremental) command.push("--incremental");
  await writeFile(planPath, JSON.stringify(fixture.plan, null, 2) + "\n");
  const errors = [];
  let assembled, assemblyMs, verifier;
  let cliExit = null, cliMs = null, receipts = null, groups = [];
  const stdout = await open(stdoutPath, "wx");
  const startedAt = new Date().toISOString();
  let start;
  try {
    if (stream) verifier = await startVerification(fixture, join(directory, "assembled"), signal);
    const stderr = await open(join(directory, "cli.stderr"), "wx");
    try {
      start = performance.now();
      cliExit = await runCli(command, ["ignore", stdout.fd, stderr.fd], signal, verifier);
      cliMs = performance.now() - start;
    } finally {
      await stderr.close();
    }
    if (cliExit.code !== 0 || cliExit.error) errors.push(`Groups CLI failed: ${cliExit.error ?? cliExit.signal ?? cliExit.code}`);
    let actual = new Map();
    try {
      receipts = JSON.parse(await readFile(stdoutPath, "utf8"));
      if (workspace && !/^[0-9a-f]{64}$/.test(receipts?.workspaceSha256 ?? "")) errors.push("Missing workspace digest");
      actual = checkReceipts(receipts, fixture.plan, errors);
    } catch (error) {
      errors.push(`Could not read Groups CLI JSON: ${error.message}`);
    }
    for (const sample of samples) {
      if (sample.receipts.workspaceSha256 !== receipts?.workspaceSha256 ||
          sample.receipts.image?.identity !== receipts?.image?.identity) errors.push("History input digest changed");
    }
    groups = await verifyOutputs(output, fixture, actual, errors, signal, verifier?.hashes);
    if (!errors.length && fixture.parts?.length) {
      const begin = performance.now();
      try {
        assembled = verifier ? await verifier.finish() : await assembleCompression({ output, parts: fixture.parts, destination: join(directory, "assembled"),
          expected: fixture.expected, signal });
      } finally {
        assemblyMs = performance.now() - begin;
      }
    }
    signal?.throwIfAborted();
  } catch (error) {
    errors.push(error.message);
  } finally {
    await stdout.close();
    await verifier?.close();
  }
  const elapsedMs = start === undefined ? null : performance.now() - start;
  const record = { image, providers, ...(workspace && { workspace: resolve(workspace) }), scratch, compressionParts,
    history, incremental, pipeline: stream, workStealing, ...(assemblyMs !== undefined && { assemblyMs }), ...(assembled && { assembled }), command, startedAt,
    endedAt: new Date().toISOString(), cliMs, elapsedMs, ok: errors.length === 0, cliExit, receipts, groups, errors };
  await writeFile(join(directory, "result.json"), JSON.stringify(record, null, 2) + "\n");
  return record;
}

function comparisonEvidence(run, fixture, hosts) {
  const image = run.receipts.image;
  if (!/^sha256:[a-f0-9]{64}$/.test(image?.identity ?? "") || !/^linux\/[^/]+$/.test(image?.platform ?? "")) {
    throw new Error("Missing immutable container image evidence");
  }
  const counts = new Map(hosts.map(({ identity }) => [identity.id, 0]));
  const byId = new Map(hosts.map(host => [host.providerId, host]));
  const workHosts = new Set();
  const kernels = new Set();
  const roots = new Set();
  for (const { id, outcome: { receipt } } of run.receipts.groups) {
    const host = byId.get(receipt.provider.id);
    if (!host || host.name !== receipt.provider.name) throw new Error(`${id}: guest receipt does not match the sampled provider`);
    counts.set(host.identity.id, counts.get(host.identity.id) + 1);
    if (id !== "probe") workHosts.add(host.identity.id);
    kernels.add(receipt.backend.nativeLinuxImage);
    roots.add(receipt.root.sha256);
  }
  for (const { name, identity } of hosts) {
    if (!workHosts.has(identity.id)) throw new Error("No verified workload ran on " + name);
  }
  const [kernel] = kernels;
  if (kernels.size !== 1 || !/^[a-f0-9]{64}$/.test(kernel ?? "")) {
    throw new Error("Expected one native Linux image digest in the guest receipts");
  }
  const verified = new Map(run.groups.flatMap(({ id, outputs }) =>
    outputs.map(proof => [id + "/" + proof.path, proof.decodedSha256 ?? proof.sha256])));
  for (const { key, decodedSha256 } of run.assembled ?? []) verified.set(key, decodedSha256);
  const proofs = {};
  for (const [key, expected] of fixture.expected) {
    if (verified.get(key) !== expected) throw new Error("Missing or invalid comparison proof " + key);
    proofs[key] = verified.get(key);
  }
  return {
    inputs: { imageIdentity: image.identity, platform: image.platform, rootSha256: [...roots][0],
      workspaceSha256: run.receipts.workspaceSha256, nativeLinuxImage: kernel },
    proofs,
    groupsByHost: Object.fromEntries(counts),
  };
}

function comparisonTimes(runs) {
  const times = runs.map(run => run.elapsedMs).sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  const medianMs = times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2;
  return { minMs: times[0], medianMs, maxMs: times.at(-1) };
}

export async function compareGroups(options, { cli, signal, pool, createFixture = createGroupsFixture } = {}) {
  const { providers, out, rounds = 5, image, sharedScratch, workspace, compressionParts } = options;
  if (providers.length !== 2 || new Set(providers).size !== 2 || providers.some(name => !name.trim())) {
    throw new Error("--compare needs two distinct --provider names");
  }
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("--rounds must be a positive integer");
  const samples = await readHistory(options);
  const arms = Object.fromEntries([["one", providers.slice(0, 1)], ["two", providers]].map(([arm, names]) => {
    const settings = { ...options, providers: names };
    return [arm, { settings, fixture: prepareFixture(settings, createFixture(names, sharedScratch, workspace, compressionParts, samples), samples) }];
  }));
  const workload = arm => arms[arm].fixture.plan.groups.map(({ provider, ...group }) => group);
  if (!isDeepStrictEqual(workload("one"), workload("two"))) throw new Error("Groups arm workloads differ");

  const directory = resolve(out);
  await mkdir(directory);
  const record = {
    scope: "End-to-end completion of the same Groups workload in independent native guests on one and two enrolled hosts.",
    method: [
      "Run scripts/measure-groups.mjs --compare with two named providers. Pin the one-host arm to the first and split the two-host arm across both.",
      "Run one then two in odd rounds and two then one in even rounds. Use a fresh directory for each arm.",
      "Time Groups CLI startup through owner-side proof verification, including assembly when requested.",
      "Match published outputs, receipt identities, root and image digests across all runs. Compare decoded archives.",
      "Divide the one-host median elapsed time by the two-host median elapsed time.",
    ],
    limitations: [
      "Results apply to the selected hosts, placement plan and observed load. The exporter and network contribute to elapsed time.",
      "Caches are retained. Host load samples bracket each arm and do not measure background work throughout an arm.",
      "Native Linux image digests identify receipt manifests that cover the kernel and initramfs.",
    ],
    image, providers, rounds, options: { workspace: workspace && resolve(workspace), sharedScratch: sharedScratch ?? false,
      incremental: options.incremental ?? false, compressionParts: compressionParts ?? 1, history: options.history ?? [],
      pipeline: options.pipeline ?? false, workStealing: options.workStealing ?? false },
    workloadSha256: hash(JSON.stringify(workload("one"))), kernels: [], runs: [], ok: false, errors: [],
  };
  async function save() {
    const temporary = join(directory, "result.json.tmp");
    await writeFile(temporary, JSON.stringify(record, null, 2) + "\n");
    await rename(temporary, join(directory, "result.json"));
  }
  await save();
  let attempt;
  try {
    signal?.throwIfAborted();
    pool ??= await (await import("../packages/cli/src/enrollment.ts")).enrolledPool();
    await pool.registry.refresh();
    const ready = pool.registry.list().filter(view => view.state === "ready");
    const selected = providers.map(name => {
      const matches = ready.filter(({ capabilities }) => capabilities.name === name || capabilities.id === name);
      const capabilities = matches[0]?.capabilities;
      if (matches.length !== 1 || capabilities.name !== name || !capabilities.backends.some(backend => backend.kind === "native-vm")) {
        throw new Error("Expected one ready native provider named " + name);
      }
      return { name, providerId: capabilities.id };
    });
    if (new Set(selected.map(host => host.providerId)).size !== 2) throw new Error("Provider names resolve to the same provider");
    const sample = async () => {
      const hosts = await Promise.all(selected.map(async host => ({ ...host, ...await pool.sampleHost(host.providerId) })));
      if (new Set(hosts.map(host => host.identity.id)).size !== 2) throw new Error("Providers share a physical host identity");
      const ids = hosts.map(host => host.identity.id);
      if (record.hostIds && !isDeepStrictEqual(record.hostIds, ids)) throw new Error("Sampled host identity changed");
      record.hostIds = ids;
      return { hosts, controllerLoadAverage: loadavg() };
    };
    for (let round = 1; round <= rounds; round++) {
      for (const arm of round % 2 ? ["one", "two"] : ["two", "one"]) {
        const { settings, fixture } = arms[arm];
        const name = `round-${round}-${arm}`;
        attempt = { round, arm, result: name + "/result.json" };
        record.runs.push(attempt);
        signal?.throwIfAborted();
        attempt.before = await sample();
        const run = await runGroups({ ...settings, out: join(directory, name) }, { cli, signal, fixture, samples });
        attempt.cliMs = run.cliMs;
        attempt.elapsedMs = run.elapsedMs;
        if (run.cliMs !== null) attempt.postCliMs = run.elapsedMs - run.cliMs;
        attempt.after = await sample();
        if (!run.ok) throw new Error(run.errors.join("\n"));
        const { inputs, proofs, groupsByHost } = comparisonEvidence(run, fixture, attempt.after.hosts.slice(0, settings.providers.length));
        attempt.inputs = inputs;
        attempt.proofs = proofs;
        attempt.groupsByHost = groupsByHost;
        if (record.inputs && !isDeepStrictEqual(record.inputs, inputs)) throw new Error("Groups input or image evidence changed");
        if (record.proofs && !isDeepStrictEqual(record.proofs, proofs)) throw new Error("Groups output proofs changed");
        record.inputs = inputs;
        record.proofs = proofs;
        record.kernels = [inputs.nativeLinuxImage];
        signal?.throwIfAborted();
        attempt.ok = true;
        await save();
      }
    }
    signal?.throwIfAborted();
    const one = comparisonTimes(record.runs.filter(run => run.arm === "one"));
    const two = comparisonTimes(record.runs.filter(run => run.arm === "two"));
    record.summary = { one, two, ratioOfMedians: one.medianMs / two.medianMs };
    record.ok = true;
  } catch (error) {
    if (attempt) attempt.ok = false;
    record.errors.push(attempt ? `Round ${attempt.round} ${attempt.arm}: ${error.message}` : error.message);
  }
  await save();
  return record;
}

if (!isMainThread && import.meta.main) {
  parentPort.postMessage(await fileHashes(workerData.file, workerData.decode));
} else if (import.meta.main) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.once(signal, interrupt);
  try {
    const { values } = parseArgs({ options: {
      image: { type: "string" }, out: { type: "string" }, provider: { type: "string", multiple: true, default: [] },
      compare: { type: "boolean" }, rounds: { type: "string" },
      "compression-parts": { type: "string", default: "1" }, history: { type: "string", multiple: true },
      pipeline: { type: "boolean" }, "work-stealing": { type: "boolean" }, incremental: { type: "boolean" }, workspace: { type: "string" }, "shared-scratch": { type: "boolean" }, help: { type: "boolean", short: "h" },
    } });
    if (values.help) console.log(usage);
    else {
      if (!values.image?.trim() || !values.out?.trim() || (!values.compare && values.rounds !== undefined)) throw new Error(usage);
      if (values.rounds !== undefined && !/^\d+$/.test(values.rounds)) throw new Error("--rounds must be a positive integer");
      const measure = values.compare ? compareGroups : measureGroups;
      const record = await measure({ image: values.image, out: values.out, providers: values.provider,
        ...(values.rounds !== undefined && { rounds: Number(values.rounds) }),
        compressionParts: Number(values["compression-parts"]), history: values.history, pipeline: values.pipeline, workStealing: values["work-stealing"], incremental: values.incremental,
        workspace: values.workspace, sharedScratch: values["shared-scratch"] }, { signal: controller.signal });
      const result = join(resolve(values.out), "result.json");
      if (!record.ok) {
        process.exitCode = 1;
        console.error(record.errors.join("\n"));
      }
      console.log(result);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
  }
}
