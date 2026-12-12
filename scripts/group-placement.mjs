// Approximate the unsharded real mix. Each pair is work milliseconds and CPU seconds.
const fallbackWork = new Map(Object.entries({
  pigz: [25_000, 70],
  gzip: [22_000, 21],
  "project-build": [9_000, 24],
  "c-build": [7_000, 27],
  browser: [7_000, 10],
  "project-test": [4_000, 15],
  install: [2_000, 3],
  probe: [10_000, 0.03],
}));

function compressor(id) {
  return /^(gzip|pigz)-\d+$/.exec(id)?.[1];
}

function countShards(groups) {
  const counts = new Map();
  for (const { id } of groups) {
    const family = compressor(id);
    if (family) counts.set(family, (counts.get(family) ?? 0) + 1);
  }
  return counts;
}

function readSamples(history) {
  const samples = new Map();
  for (const run of history) {
    if (run?.ok !== true || !Array.isArray(run.errors) || run.errors.length !== 0 ||
        run.receipts?.published !== true || run.receipts.error !== undefined ||
        !Array.isArray(run.receipts.groups) || !Array.isArray(run.groups)) continue;

    const receipts = new Map(run.receipts.groups.map(receipt => [receipt?.id, receipt]));
    const ids = new Set(run.groups.map(group => group?.id));
    if (ids.size !== run.groups.length || receipts.size !== run.receipts.groups.length ||
        ids.size !== receipts.size || [...ids].some(id => typeof id !== "string" || !id.trim())) continue;
    if (run.groups.some(({ id }) => {
      const receipt = receipts.get(id);
      return !receipt || receipt.error !== undefined || receipt.outcome?.status !== "done" || receipt.outcome.exitCode !== 0;
    })) continue;

    const shardCounts = countShards(run.groups);
    for (const { id, observation, guest } of run.groups) {
      const { setupMs, durationMs, status, error } = observation ?? {};
      const cpuSeconds = guest?.workCpuSeconds;
      if (status !== 0 || error !== undefined || !Number.isFinite(setupMs) || setupMs < 0 ||
          !Number.isFinite(durationMs) || durationMs <= 0 || !Number.isFinite(setupMs + durationMs) ||
          !Number.isFinite(cpuSeconds) || cpuSeconds < 0) continue;
      const list = samples.get(id) ?? [];
      list.push({ setupMs, durationMs, cpuSeconds, shards: shardCounts.get(compressor(id)) });
      samples.set(id, list);
    }
  }
  return samples;
}

function median(values) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : values[middle - 1] / 2 + values[middle] / 2;
}

function estimate(group, samples, family, shards) {
  const exact = samples.get(group.id)?.filter(sample => sample.shards === shards);
  const whole = family && samples.get(family);
  const sample = exact?.length ? exact : whole;
  // Whole-job timings assume equal work per shard. Every shard still pays setup.
  const divisor = exact?.length ? 1 : shards ?? 1;
  if (sample?.length) return {
    durationMs: median(sample.map(value => value.setupMs + value.durationMs / divisor)),
    cpuSeconds: median(sample.map(value => value.cpuSeconds / divisor)),
  };

  const [durationMs, cpuSeconds] = fallbackWork.get(family ?? group.id) ?? [1_000, group.cpus];
  return { durationMs: durationMs / divisor, cpuSeconds: cpuSeconds / divisor };
}

// The fleet scans the queue in plan order, skipping jobs that cannot fit yet.
function forecast(jobs, cores) {
  const pending = [...jobs];
  const running = [];
  let time = 0, used = 0, completion;
  while (pending.length > 0) {
    for (let index = 0; index < pending.length;) {
      const job = pending[index];
      if (used + job.group.cpus > cores) {
        index++;
        continue;
      }
      pending.splice(index, 1);
      used += job.group.cpus;
      const end = time + job.durationMs;
      running.push({ cpus: job.group.cpus, end });
      if (job === jobs.at(-1)) completion = end;
    }
    if (pending.length === 0) break;
    time = Math.min(...running.map(job => job.end));
    for (let index = running.length - 1; index >= 0; index--) {
      if (running[index].end > time) continue;
      used -= running[index].cpus;
      running.splice(index, 1);
    }
  }
  return { completion, finish: Math.max(time, ...running.map(job => job.end)) };
}

export function placeGroups(groups, providers, history = [], cores = 20) {
  if (providers.length < 1 || providers.length > 2 || providers.some(name => typeof name !== "string" || !name.trim()) ||
      new Set(providers).size !== providers.length) throw new Error("Expected one or two distinct provider names");
  if (!Number.isSafeInteger(cores) || cores < 1) throw new Error("Expected a positive integer core limit");
  const ids = new Set();
  for (const { id, cpus } of groups) {
    if (typeof id !== "string" || !id.trim() || ids.has(id.toLowerCase())) throw new Error("Expected distinct group IDs");
    ids.add(id.toLowerCase());
    if (!Number.isSafeInteger(cpus) || cpus < 1 || cpus > cores) {
      throw new Error(`Expected group ${id} to request between 1 and ${cores} cores`);
    }
  }

  const samples = readSamples(history);
  const shardCounts = countShards(groups);
  const jobs = groups.map(group => {
    const family = compressor(group.id);
    return { group, family, ...estimate(group, samples, family, shardCounts.get(family)) };
  });
  jobs.sort((a, b) => Number(b.group.id === "probe") - Number(a.group.id === "probe") ||
    b.durationMs - a.durationMs || b.cpuSeconds - a.cpuSeconds);

  const hosts = providers.map(name => ({ name, jobs: [], shards: new Map(), finish: 0, cpuSeconds: 0 }));
  return jobs.map(job => {
    const { group, family, cpuSeconds } = job;
    const fewestShards = Math.min(...hosts.map(host => host.shards.get(family) ?? 0));
    const candidates = group.id === "probe" ? hosts.slice(0, 1)
      : hosts.filter(host => (host.shards.get(family) ?? 0) === fewestShards);
    const placements = candidates.map(host => {
      const result = forecast([...host.jobs, job], cores);
      const makespan = Math.max(result.finish, ...hosts.filter(other => other !== host).map(other => other.finish));
      return { host, makespan, ...result };
    });
    // When either host can finish the work at the same time, favor the lighter CPU load.
    placements.sort((a, b) => a.makespan - b.makespan || a.completion - b.completion ||
      a.host.cpuSeconds - b.host.cpuSeconds || a.finish - b.finish);
    const [{ host, finish }] = placements;
    host.jobs.push(job);
    host.finish = finish;
    host.cpuSeconds += cpuSeconds;
    if (family) host.shards.set(family, (host.shards.get(family) ?? 0) + 1);
    return { ...group, provider: host.name };
  });
}
