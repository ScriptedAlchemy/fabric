import { readFileSync } from "node:fs";

const results = new URL("../demos/cluster/results/", import.meta.url);
const arms = ["one", "two"];
const positive = value => Number.isFinite(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value > 0;
const sum = values => values.reduce((total, value) => total + value, 0);
const sha256 = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function requireEvidence(valid, message) {
  if (!valid) throw new Error(message);
}

function paired(rounds, readRound) {
  return arms.map((arm, i) => Array.from({ length: rounds }, (_, index) => readRound(arm, i + 1, index + 1)));
}

function onlyRound(runs, label) {
  requireEvidence(runs.length === 1, label + " must have exactly one measured sample");
  return runs[0];
}

function hashTimes(record) {
  const hosts = record.hostOrder?.slice(0, 2);
  requireEvidence(hosts?.length === 2 && hosts.every(Boolean) && new Set(hosts).size === 2,
    "expected distinct Span hosts in placement order");
  requireEvidence(sha256(record.outputManifestSha256), "missing the hash workers' output manifest SHA-256");
  return paired(6, (arm, guests, round) => {
    const label = arm + " machine arm, round " + round;
    const [, , workMs, , workers, cpuMs] = onlyRound(record.samples.filter(sample => sample?.[0] === round && sample[1] === guests), label);
    requireEvidence(workers?.length === guests && workers.every(count) && sum(workers) === 80 &&
      cpuMs?.length === guests && cpuMs.every(positive), label + " needs 80 verified workers and CPU work on every guest");
    return workMs;
  });
}

function developerTimes(record) {
  const origin = record.hosts?.origin?.split(",")[0];
  const originModel = origin?.split(" ")[0];
  requireEvidence(originModel, "missing developer run origin");
  return arms.map((arm, i) => {
    const runs = record.runs.filter(run => i === 0
      ? run.arrangement === "one machine" && run.peer === null
      : run.arrangement === "two machines" && record.hosts.peers[run.name]?.startsWith(originModel + " "));
    requireEvidence(runs.length === 2 && new Set(runs.map(run => run.name)).size === 2,
      arm + " machine arm needs two distinct runs with the origin's machine model");
    return runs.map(run => {
      const successful = run.exit === 0 && ["build", "tests"].every(job =>
        run.output?.some(line => line.startsWith(job + ": exit 0 after ")));
      const testsPassed = run.tests?.length === 3 && [142, 1288, 146].every((number, index) =>
        run.tests[index]?.startsWith(number + " passed "));
      requireEvidence(successful && testsPassed && /^Finished /.test(run.cargoFinished),
        run.name + " needs a successful build and all 1,576 passing tests");
      requireEvidence(run.members?.length === i + 1 && new Set(run.members.map(member => member.id)).size === i + 1 &&
        run.members.every(member => member.id && positive(member.cpuSeconds)), run.name + " needs distinct members with CPU work");
      if (i === 1) {
        requireEvidence(run.peer === record.hosts.peers[run.name] && run.peer.split(",")[0] !== origin &&
          run.placed?.some(process => process.member === run.members[1].name && process.argv0 === "sh" &&
            process.exit?.status === 0 && positive(process.userSeconds)), run.name + " needs a successful build on the second machine");
      }
      return run.wallSeconds;
    });
  });
}

function batchTimes(record) {
  const runs = record.runs.filter(run => run.fabric === "n2" && run.backend === "native");
  const digest = runs[0]?.stdoutDigestSha256Prefix;
  const [origin] = Object.keys(runs.find(run => run.arm === "one")?.jobsPerProvider ?? {});
  const providers = Object.keys(runs.find(run => run.arm === "two")?.jobsPerProvider ?? {});
  const hosts = providers.map(provider => record.hosts?.[provider]?.split(",")[0]);
  requireEvidence(typeof digest === "string" && /^[a-f0-9]{16}$/.test(digest), "missing Batch output digest");
  requireEvidence(providers.includes(origin) && hosts.every(Boolean) && new Set(hosts).size === 2,
    "expected distinct hosts in the n2 fleet");
  return arms.map((arm, i) => {
    const samples = runs.filter(run => run.arm === arm);
    requireEvidence(samples.length === 2 && new Set(samples.map(run => run.order)).size === 2,
      arm + " machine arm needs two distinct native runs");
    return samples.map(run => {
      const label = "Batch run " + run.order;
      const jobs = Object.entries(run.jobsPerProvider ?? {});
      requireEvidence(run.exitCode === 0 && /^24 done, 0 failed, 0 queued\b/.test(run.batchSummary) &&
        run.receiptBackends?.["native-vm"] === 24 && run.stdoutDigestSha256Prefix === digest,
        label + " needs 24 successful native jobs with matching output");
      requireEvidence(jobs.length === i + 1 && jobs.every(([provider, completed]) =>
        (i === 0 ? provider === origin : providers.includes(provider)) && count(completed)) &&
        sum(jobs.map(([, completed]) => completed)) === 24, label + " needs completed jobs on every provider");
      return run.wallSeconds;
    });
  });
}

function splitGroupsTimes(record) {
  const workload = ["browser", "c-build", "gzip-0", "gzip-1", "install", "pigz-0", "pigz-1", "project-build", "project-test"];
  const providers = Object.keys(record.providers ?? {});
  const identities = Object.values(record.providers ?? {});
  requireEvidence(identities.length === 2 && identities.every(Boolean) && new Set(identities).size === 2,
    "expected two distinct Groups providers");
  return paired(5, (arm, hosts, round) => {
    const label = arm + " machine arm, round " + round;
    const run = onlyRound(record.runs.filter(run => run?.arm === arm && run.round === round), label);
    const jobs = run.jobs ?? {};
    requireEvidence(Object.keys(jobs).length === workload.length + 1 && jobs.probe && workload.every(id => jobs[id]),
      label + " needs the nine workload jobs and the probe");
    const workHosts = new Set(workload.map(id => jobs[id].host));
    requireEvidence(run.proofs === 10 && sha256(run.resultSha256), label + " needs all ten verified proofs");
    requireEvidence(Object.values(jobs).every(job => providers.slice(0, hosts).includes(job.host) && positive(job.cpuSeconds)) &&
      workHosts.size === hosts, label + " needs ten jobs with useful work on every host");
    return run.elapsedMs;
  });
}

function pairedGroupsTimes(record) {
  const proofs = Object.values(record.proofs ?? {});
  requireEvidence(proofs.length === 10 && proofs.every(sha256), "expected ten aggregate Groups output proofs");
  return paired(5, (arm, _hosts, round) => {
    const label = arm + " machine arm, round " + round;
    const [, , elapsedMs, , , , , cpuSeconds] = onlyRound(record.samples.filter(sample => sample?.[0] === round && sample[1] === arm), label);
    requireEvidence(cpuSeconds?.length === 8 && cpuSeconds.every(positive), label + " needs CPU evidence for eight jobs");
    return elapsedMs;
  });
}

function row(work, mode, name, readTimes, { unitsPerSecond = 1000, showBoth = false } = {}) {
  const filename = name + ".json";
  try {
    const times = readTimes(JSON.parse(readFileSync(new URL(filename, results), "utf8")));
    const cells = times.map((samples, i) => {
      requireEvidence(samples.every(positive), arms[i] + " machine arm needs finite positive measured times");
      const sorted = samples.toSorted((a, b) => a - b);
      if (showBoth) return sorted.map(time => Math.round(time / unitsPerSecond) + " s").join(" and ");
      const middle = Math.floor(sorted.length / 2);
      const median = (sorted[middle] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2;
      return (median / unitsPerSecond).toFixed(2) + " s";
    });
    return "| " + [work, mode, ...cells, times[0].length].join(" | ") + " |";
  } catch (error) {
    throw new Error(filename + ": " + error.message);
  }
}

try {
  console.log([
    "| Work | Mode | One machine | Two machines | Runs per setup |",
    "| --- | --- | ---: | ---: | ---: |",
    row("[One shell starts 80 workers that each hash 1 GiB](demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines)",
      "Span", "span-automatic-scaling-2026-12-13", hashTimes),
    row("[An Rspack build beside 1,576 T3 Code tests](docs/day-to-day.md#the-numbers-first)",
      "Span", "span-developer-day-2026-12-13", developerTimes, { unitsPerSecond: 1, showBoth: true }),
    row("[24 hash jobs from one batch file](docs/reference.md#one-machine-versus-two)",
      "Batch", "batch-native-vm-arm-2026-12-06", batchTimes, { unitsPerSecond: 1 }),
    row("[Eight CI tasks with gzip and pigz each split in two](docs/reference.md#one-machine-versus-two)",
      "Groups", "groups-split-2026-12-12", splitGroupsTimes),
    row("[Eight CI jobs with separate, unsplit gzip and pigz](demos/cluster/BENCHMARKS.md#paired-groups-workload-on-two-gb10-hosts)",
      "Groups", "groups-paired-gb10-2026-12-13", pairedGroupsTimes),
  ].join("\n"));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
