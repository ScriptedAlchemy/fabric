import assert from "node:assert/strict";

export function trackPageTransfers(pager) {
  let previous = {};
  return () => {
    const { faults, compressionNegotiated, contextThreadIds, modelRestored, ownershipMlTrainingCount, windowPeak, windowInFlightPeak, prefetchInFlight, ...totals } = pager.stats(true);
    const delta = Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, value - (previous[key] ?? 0)]));
    previous = totals;
    const hottest = faults.sort((a, b) => b[1] + b[2] - a[1] - a[2]).slice(0, 5);
    return { compression: compressionNegotiated, contextThreadIds, modelRestored, ownershipMlTrainingCount, windowPeak, windowInFlightPeak, prefetchInFlight, ...delta, hottest };
  };
}

export async function measureLocality(vm, executable, bootMs, readAhead) {
  const { pager, primaryCpus, remoteCpus } = vm.cluster;
  assert.ok(primaryCpus >= 2, "The affinity comparison needs two primary vCPUs");
  const remote = primaryCpus + remoteCpus - 1;
  const counters = trackPageTransfers(pager);
  function record(phase, wallMs, extra = {}) {
    console.log("BENCH", JSON.stringify({ phase, readAhead, wallMs, ...extra, ...counters() }));
  }
  record("boot", bootMs);
  await vm.mount("/benchmark", { locality: new Uint8Array(executable) }, { readOnly: true });
  async function checked(command, args) {
    const result = await vm.exec(command, args, { timeout: 120_000 });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    return result.stdout.trim();
  }
  await checked("sh", ["-ec", "cp /benchmark/locality /tmp/locality && chmod 700 /tmp/locality"]);
  const numa = await checked("sh", ["-c", "if test -r /sys/devices/system/node/online; then cat /sys/devices/system/node/online; else echo unavailable; fi"]);
  record("setup", null, { numa });
  const cases = [["sequential", remote], ["permuted", remote],
    ...["shared", "adjacent", "separated"].flatMap(mode => [[mode, 1], [mode, remote], [mode, -1]])];
  const samples = new Map();
  async function measure(mode, cpu, rep, policy) {
    const start = performance.now();
    const output = await checked("/tmp/locality", [mode, String(cpu)]);
    const match = /^kernelMs=([0-9.]+) (?:cpus=(\d+,\d+) )?sum=(\d+)$/.exec(output);
    assert.ok(match, output);
    const kernelMs = Number(match[1]);
    record(mode, performance.now() - start, { cpu, rep, policy, kernelMs, finishedOn: match[2], sum: Number(match[3]) });
    return kernelMs;
  }
  for (let rep = 0; rep < 3; ++rep) {
    for (const [mode, cpu] of rep % 2 ? [...cases].reverse() : cases) {
      const elapsed = await measure(mode, cpu, rep, "fixed");
      if (rep < 2) {
        const key = `${mode}/${cpu}`;
        samples.set(key, (samples.get(key) ?? 0) + elapsed);
      }
    }
  }
  if (process.env.PAGER_LEARN_AFFINITY === "1") {
    for (const mode of ["shared", "adjacent", "separated"]) {
      const cpu = samples.get(`${mode}/1`) <= samples.get(`${mode}/${remote}`) ? 1 : remote;
      await measure(mode, cpu, 3, "learned");
    }
  }
}
