export const sparkCpus = 20;

export function sparkHostTrialCpus(cpus = sparkCpus) {
  if (cpus !== sparkCpus) throw new RangeError("Independent guests in a two-Spark trial require exactly 20 CPUs each");
  return cpus;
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
