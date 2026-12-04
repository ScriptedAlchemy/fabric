// What do two members fetch from each other while work is running? On a pair
// (see local-pair.mjs) the independent jobs of independent-jobs.mjs run in a
// loop over both members. A few seconds in, the 25 hottest 64 KiB units of the
// next few seconds are read from both pagers and each of their sixteen 4 KiB
// pages is named by the kernel's /proc/kw_what while the jobs are still
// running: a task's stack, a slab cache, a file's page cache, and so on.
// It attributes, it does not time: a unit's fetches are split evenly over its
// sixteen pages, which is an approximation when only one of them is hot.
//   node demos/fabric/what-is-hot.mjs <kernel with /proc/kw_what> [manifest]
import { setTimeout as delay } from "node:timers/promises";
import { jobs } from "./independent-jobs.mjs";
import { unitBytes, withPair } from "./local-pair.mjs";

const [kernelPath, manifest] = process.argv.slice(2);
const seconds = Number(process.env.SAMPLE_SECONDS ?? 5);

await withPair({ self: import.meta.url, kernelPath, manifest }, async ({ vm, sh, report, cpus, log }) => {
  await sh("test -w /proc/kw_what");
  await sh("cat > /tmp/jobs.sh", jobs);
  const pageBytes = 4096, perUnit = unitBytes / pageBytes;
  await sh(`(end=$(( $(date +%s) + ${seconds + 40} )); while [ $(date +%s) -lt $end ]; do sh /tmp/jobs.sh ${cpus} >/dev/null 2>&1; done) >/dev/null 2>&1 & echo $! > /tmp/loop.pid`);
  await delay(3000);
  await vm.fabric.stats({ hottest: 100 });
  await delay(seconds * 1000);
  const stats = await vm.fabric.stats({ hottest: 100 });
  const total = {};
  let all = 0;
  for (const side of [stats.primary, stats.secondary]) {
    all += side.readFaults + side.writeFaults;
    for (const [page, reads, writes] of side.hottest) total[page] = (total[page] ?? 0) + reads + writes;
  }
  const top = Object.entries(total).map(([page, faults]) => ({ page: Number(page), faults })).sort((a, b) => b.faults - a.faults).slice(0, 25);
  // One shell asks about every page of every hot unit while the jobs still run.
  const frames = top.flatMap(unit => Array.from({ length: perUnit }, (_, i) => unit.page * perUnit + i));
  const lines = (await sh(`for p in ${frames.join(" ")}; do echo $p > /proc/kw_what; cat /proc/kw_what; done`)).split("\n");
  // "stack pid 71 comm awk cpu 3" -> "stack awk"; "slab task_struct" stays; "file tmpfs ino 12 out3" -> "file tmpfs".
  const kind = line => line.startsWith("stack ") ? "stack " + (/comm (\S+)/.exec(line)?.[1] ?? "?") :
    line.startsWith("file ") ? line.split(" ").slice(0, 2).join(" ") : line.startsWith("kernel") ? "kernel (unnamed)" : line;
  const byKind = {};
  top.forEach((unit, u) => {
    unit.share = Math.round(unit.faults / all * 1000) / 10;
    unit.pages = lines.slice(u * perUnit, (u + 1) * perUnit);
    for (const line of unit.pages) byKind[kind(line)] = (byKind[kind(line)] ?? 0) + unit.faults / perUnit;
  });
  const kinds = Object.entries(byKind).map(([name, faults]) => ({ name, share: Math.round(faults / all * 1000) / 10 })).sort((a, b) => b.share - a.share);
  // By pid: a pattern for the loop would also match the shell running this line.
  await sh("kill $(cat /tmp/loop.pid) 2>/dev/null || true; killall awk 2>/dev/null || true");
  const { kernel, ...rest } = report();
  for (const k of kinds.slice(0, 15)) log(`${String(k.share).padStart(5)}%  ${k.name}`);
  console.log(JSON.stringify({ kernelSha256: kernel.sha256, ...rest, sampleSeconds: seconds, fetchFaults: all,
    top25Share: Math.round(top.reduce((n, unit) => n + unit.faults, 0) / all * 1000) / 10, kinds, units: top }, null, 1));
});
