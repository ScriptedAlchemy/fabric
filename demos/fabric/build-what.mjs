// What do two members fetch from each other during a real build, from start to
// finish? On a pair (see local-pair.mjs) a cargo build from the prepared Rspack
// disk runs free over both members. Every SAMPLE_SECONDS the 100 hottest 64 KiB
// units of the interval are read from both pagers, and each 4 KiB page of the
// top 25 is named by the kernel's /proc/kw_what while the build is running: a
// task's stack, a slab cache, a file's page cache, a page table, and so on.
// It attributes, it does not time: the sampling itself runs commands in the
// guest, and a unit's fetches are split evenly over its sixteen pages.
//   node demos/fabric/build-what.mjs <kernel with /proc/kw_what> <static AArch64 pin> <build.img> [manifest]
// CARGO_PACKAGE picks the crate (default rspack); CARGO_TARGET=disk for a build too large for guest RAM.
// PAIR_LIVE gives the same view of any run as it goes (see local-pair.mjs).
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { inBuildRoot, setup } from "./cargo-guest.mjs";
import { unitBytes, withPair } from "./local-pair.mjs";
import { addKinds, kindShares, share } from "./pair-sample.mjs";

const [kernelPath, pinPath, disk, manifest] = process.argv.slice(2);
const pkg = process.env.CARGO_PACKAGE ?? "rspack";
const target = process.env.CARGO_TARGET === "disk" ? "disk" : "tmpfs";
const seconds = Number(process.env.SAMPLE_SECONDS ?? 30);

await withPair({ self: import.meta.url, kernelPath, manifest, disk }, async ({ sh, meter, sample, report, log }) => {
  await sh("test -w /proc/kw_what");
  await sh("cat > /tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile(pinPath)));
  await sh(`set -- ${target}\n${setup}`);
  const build = inBuildRoot(`cd /work/rspack; cargo build --locked --offline -p ${pkg} >/tmp/cargo.log 2>&1; echo $? > /tmp/cargo.done`);
  await sh(`rm -f /buildroot/tmp/cargo.done; (${build}) >/dev/null 2>&1 &`);
  const window = await meter.open();
  const byKind = {}, byUnit = new Map(), series = [];
  let all = 0, named = 0;
  const started = performance.now();
  for (;;) {
    await delay(seconds * 1000);
    const { readFaults, writeFaults, units } = await sample(window, { top: 25 });
    const faults = readFaults + writeFaults;
    addKinds(byKind, units);
    for (const unit of units) {
      const seen = byUnit.get(unit.page) ?? { page: unit.page, count: 0 };
      byUnit.set(unit.page, { ...seen, count: seen.count + unit.faults, pages: unit.pages });
      named += unit.faults;
    }
    all += faults;
    const done = await sh("cat /buildroot/tmp/cargo.done 2>/dev/null || true");
    series.push({ atSeconds: Math.round((performance.now() - started) / 1000), faults, top25: units.reduce((n, unit) => n + unit.faults, 0) });
    log(`${series.at(-1).atSeconds}s: ${faults} fetch faults, ${Math.round(named / all * 100)}% named so far`);
    if (done !== "") {
      if (done !== "0") throw new Error(`cargo exited with ${done}: ${await sh("tail -5 /buildroot/tmp/cargo.log")}`);
      break;
    }
  }
  await window.close();
  const kinds = kindShares(byKind, all);
  const units = [...byUnit.values()].sort((a, b) => b.count - a.count).slice(0, 60).map(unit => ({ ...unit, address: "0x" + (unit.page * unitBytes).toString(16), share: share(unit.count, all) }));
  const { kernel, ...rest } = report();
  for (const k of kinds.slice(0, 25)) log(`${String(k.share).padStart(5)}%  ${k.name}`);
  console.log(JSON.stringify({ kernelSha256: kernel.sha256, ...rest, package: pkg, sampleSeconds: seconds, buildSeconds: series.at(-1).atSeconds,
    fetchFaults: all, namedShare: share(named, all), kinds, units, series }, null, 1));
});
