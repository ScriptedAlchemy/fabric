// node demos/fabric/placement-receipt.mjs <hosted trial log> > receipt.json
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const lines = (await readFile(process.argv[2], "utf8")).trim().split(/\r?\n/);
function record(prefix) {
  const matches = lines.filter(line => line.startsWith(prefix));
  assert.equal(matches.length, 1, `Expected one ${prefix} record`);
  return JSON.parse(prefix === "SOURCE " ? matches[0].slice(prefix.length) : matches[0]);
}
const source = record("SOURCE ");
assert.match(source.commit, /^[a-f0-9]{40}$/);
assert.match(source.kernel, /^[a-f0-9]{64}$/);
assert.equal(source.sourceMode, "git archive");

const run = record('{"selected"'), { selected, fabric, placement, output } = run;
const count = selected.length, calibrated = fabric.placement;
assert.ok(count >= 3);
assert.equal(new Set(selected).size, count);
assert.ok(selected.every(name => /^[a-z][a-z0-9_]*$/.test(name)));
assert.equal(placement.hosts.length, count);
assert.equal(fabric.policy.placement === "learned", Boolean(calibrated));
if (calibrated) {
  assert.equal(calibrated.members.length, count);
  assert.equal(calibrated.waitUs.length, count);
  assert.ok(calibrated.waitUs.every(value => value > 0));
  assert.equal(calibrated.outcomeScores.length, count);
  assert.ok(calibrated.owners.tables > 0);
}
assert.ok(selected.every(name => lines.includes(name + " released")));

const nodes = output.filter(line => line.startsWith("node ")).map(line => {
  const [, id, list, size] = line.match(/^node (\d+) ([\d,-]+) (\d+)$/);
  return { id: Number(id), list, memoryKiB: Number(size) };
}).sort((a, b) => a.id - b.id);
const regions = calibrated?.owners.regionsByOwner;
if (calibrated) {
  assert.equal(nodes.length, count);
  assert.equal(regions.length, count + 1);
  assert.equal(regions.reduce((sum, value) => sum + value, 0), placement.memoryMiB * 16);
}
assert.ok(nodes.length > 0 && nodes.every(node => node.memoryKiB > 0));
const endpoints = snapshot => [snapshot.primary, ...snapshot.secondary.members.map(peer => peer.stats)];
const beforeExec = endpoints(fabric.beforeExec), afterExec = endpoints(fabric.stats);
assert.equal(beforeExec.length, count);
assert.equal(afterExec.length, count);
const members = selected.map((member, i) => {
  const { role, cpus, link, paging } = placement.hosts[i];
  if (fabric.policy.placement) {
    assert.equal(nodes.length, count);
    assert.equal(nodes[i].id, i);
    assert.equal(nodes[i].list, cpus[0] === cpus[1] ? String(cpus[0]) : cpus.join("-"));
  }
  const traffic = fabric.receipts.receipts[i].map(({ channel, sent, received, exitCode }) => {
    assert.ok(exitCode === undefined || exitCode === 0);
    assert.ok(sent > 0 && received > 0);
    return { channel, sent, received, exitCode };
  });
  if (i > 0) assert.ok(traffic.some(row => row.channel === "paging"));
  const pagerDelta = Object.fromEntries(["wireBytesSent", "waitNs", "waited"].map(key => {
    const value = afterExec[i][key] - beforeExec[i][key];
    assert.ok(Number.isSafeInteger(value) && value >= 0);
    return [key, value];
  }));
  return { member, role, cpus, pagerDelta, link, paging, traffic, ...(calibrated && {
    faultWaitUs: calibrated.waitUs[i], exclusiveRegions: regions[i + 1], outcomeScore: calibrated.outcomeScores[i] }) };
});
const onlineCpus = members.reduce((sum, { cpus }) => sum + cpus[1] - cpus[0] + 1, 0);
assert.equal(placement.guest.onlineCpus, onlineCpus);
const workers = output.filter(line => line.startsWith("worker "));
assert.equal(workers.length, 9);
const hashes = workers.map((line, index) => {
  const expected = createHash("sha256").update(`worker ${index + 1} epoch 8\n`).update(Buffer.alloc(4 * 65536)).digest("hex");
  assert.equal(line, `worker ${index + 1} ${expected}`);
  return expected;
});
const rows = (start, end) => Object.fromEntries([...output.slice(start, end).join(" ").matchAll(/(\w+) (\d+)/g)].map(([, key, value]) => [key, Number(value)]));
const before = rows(output.indexOf("before") + 1, output.indexOf(workers[0]));
const after = rows(output.indexOf("after") + 1);
assert.ok(Object.hasOwn(before, "policy_decisions") && Object.hasOwn(after, "policy_decisions"));
const delta = Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]));
const report = { source: { runtime: source.commit, kernelSha256: source.kernel }, policy: fabric.policy.placement ?? "linux",
  workload: { writers: workers.length, writesPerWorker: 8, zeroBytesAfterHeader: 262144, verifiedSha256: hashes },
  guest: { ...placement.guest, nodes }, members, timingMs: run.timing, workloadCounterDelta: delta,
  finalKernelCounters: calibrated?.kwmove ?? after, leasesReleased: selected };
if (calibrated) {
  assert.ok(delta.policy_decisions > 0, "Guest workload must exercise priced placements");
  const { dropped, displaced, examples, exploreShift, coefficients } = calibrated;
  const strata = calibrated.strata.map(({ from, to, stratum, stay, move, override }) => {
    const a = calibrated.members.indexOf(from), b = calibrated.members.indexOf(to);
    assert.ok(a >= 0 && b >= 0);
    return { from: selected[a], to: selected[b], stratum, stay, move, override };
  });
  const { regionsByOwner, ...ownerSampler } = calibrated.owners;
  const { updates, writtenBytes, consideredBytes } = calibrated.publication;
  assert.ok(updates > 0 && writtenBytes >= 0 && writtenBytes <= consideredBytes);
  report.calibration = { examples, displaced, dropped, exploreShift, coefficients, strata };
  report.regionOwners = { bytesPerRegion: 65536, publication: { updates, writtenBytes, consideredBytes }, noExclusiveOwner: regionsByOwner[0], sampler: ownerSampler };
} else {
  assert.equal(after.policy_decisions, 0, "Linux control must not activate fabric wake-up placement");
  assert.equal(after.residency_samples, 0, "Linux control must not activate residency sampling");
  assert.equal(after.residency_redirects, 0, "Linux control must not redirect from residency");
}
console.log(JSON.stringify(report, null, 2));
