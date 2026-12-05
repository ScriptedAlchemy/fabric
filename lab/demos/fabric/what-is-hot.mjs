// What do two members fetch from each other while work is running? On a pair
// (see local-pair.mjs) the independent jobs of independent-jobs.mjs run in a
// loop over both members. A few seconds in, the 25 hottest 64 KiB units of the
// next few seconds are read from both pagers and each of their sixteen 4 KiB
// pages is named by the kernel's /proc/kw_what while the jobs are still
// running: a task's stack, a slab cache, a file's page cache, and so on.
// It attributes, it does not time: a unit's fetches are split evenly over its
// sixteen pages, which is an approximation when only one of them is hot.
// PAIR_LIVE gives the same view of any run, every few seconds (see local-pair.mjs).
//   node lab/demos/fabric/what-is-hot.mjs <kernel with /proc/kw_what> [manifest]
import { setTimeout as delay } from "node:timers/promises";
import { jobs } from "./independent-jobs.mjs";
import { withPair } from "./local-pair.mjs";
import { addKinds, kindShares, share } from "./pair-sample.mjs";

const [kernelPath, manifest] = process.argv.slice(2);
const seconds = Number(process.env.SAMPLE_SECONDS ?? 5);

await withPair({ self: import.meta.url, kernelPath, manifest }, async ({ sh, meter, sample, report, cpus, log }) => {
  await sh("test -w /proc/kw_what");
  await sh("cat > /tmp/jobs.sh", jobs);
  await sh(`(end=$(( $(date +%s) + ${seconds + 40} )); while [ $(date +%s) -lt $end ]; do sh /tmp/jobs.sh ${cpus} >/dev/null 2>&1; done) >/dev/null 2>&1 & echo $! > /tmp/loop.pid`);
  await delay(3000);
  const window = await meter.open();
  await delay(seconds * 1000);
  // One shell asks about every page of every hot unit while the jobs still run.
  const { readFaults, writeFaults, units } = await sample(window, { top: 25 });
  await window.close();
  const all = readFaults + writeFaults;
  for (const unit of units) unit.share = share(unit.faults, all);
  const kinds = kindShares(addKinds({}, units), all);
  // By pid: a pattern for the loop would also match the shell running this line.
  await sh("kill $(cat /tmp/loop.pid) 2>/dev/null || true; killall awk 2>/dev/null || true");
  const { kernel, ...rest } = report();
  for (const k of kinds.slice(0, 15)) log(`${String(k.share).padStart(5)}%  ${k.name}`);
  console.log(JSON.stringify({ kernelSha256: kernel.sha256, ...rest, sampleSeconds: seconds, fetchFaults: all,
    top25Share: share(units.reduce((n, unit) => n + unit.faults, 0), all), kinds, units }, null, 1));
});
