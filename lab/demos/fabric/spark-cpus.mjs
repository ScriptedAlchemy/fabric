import assert from "node:assert/strict";

export const sparkCpus = 20;
export const pairCpus = 2 * sparkCpus;

export function sparkTrialShape({ cpus = pairCpus, primaryCpus = sparkCpus } = {}) {
  if (cpus !== pairCpus || primaryCpus !== sparkCpus) {
    throw new RangeError("Two-Spark compute trials require exactly 40 vCPUs, 20 on each host");
  }
  return { cpus, primaryCpus };
}

export function sparkHostTrialCpus(cpus = sparkCpus) {
  if (cpus !== sparkCpus) throw new RangeError("Independent guests in a two-Spark trial require exactly 20 CPUs each");
  return cpus;
}

export function checkSparkRanges(primary, secondary) {
  assert.deepEqual([primary, secondary], [[0, 19], [20, 39]], "Expected 20 vCPUs on each Spark");
}

export async function checkSparkGuest(vm) {
  checkSparkRanges(vm.fabric.cpus.primary, vm.fabric.cpus.secondary);
  const result = await vm.exec("cat", ["/sys/devices/system/cpu/online"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const online = result.stdout.trim();
  assert.equal(online, "0-39", "Guest Linux must bring all 40 vCPUs online before benchmarking");
  return online;
}

export function isSpark({ platform, hardwareModel, host, name }) {
  return (!platform || platform === "linux-arm64") &&
    (/\b(?:DGX[ -]Spark|GX10|GB10)\b/i.test(hardwareModel ?? "") ||
      [host, name].some(value => /^(?:gx10|spark)(?:[._-]|\d|$)/i.test(value ?? "")));
}

export function isSparkPair(hosts) {
  if (hosts.length !== 2 || !hosts.every(isSpark)) return false;
  const [a, b] = hosts;
  if (a.bootId && b.bootId) return a.bootId !== b.bootId;
  return !a.host || !b.host || a.host !== b.host;
}
