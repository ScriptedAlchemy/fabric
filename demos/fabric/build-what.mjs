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
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { inBuildRoot, setup } from "./cargo-guest.mjs";
import { unitBytes, withPair } from "./local-pair.mjs";

const [kernelPath, pinPath, disk, manifest] = process.argv.slice(2);
const pkg = process.env.CARGO_PACKAGE ?? "rspack";
const target = process.env.CARGO_TARGET === "disk" ? "disk" : "tmpfs";
const seconds = Number(process.env.SAMPLE_SECONDS ?? 30), perUnit = unitBytes / 4096;

// "stack pid 71 comm rustc cpu 3" -> "stack rustc"; "file wda ino 12 libfoo.rlib" -> "file .rlib"; slab caches keep their name.
function kind(line) {
  if (line.startsWith("stack ")) return "stack " + (/comm (\S+)/.exec(line)?.[1] ?? "?");
  if (line.startsWith("file ")) {
    const [, fs, , , name = ""] = line.split(" ");
    const dot = name.lastIndexOf(".");
    return `file ${fs} ${dot > 0 ? name.slice(dot) : name || "(unnamed)"}`;
  }
  return line.startsWith("kernel") ? "kernel (unnamed)" : line;
}

await withPair({ self: import.meta.url, kernelPath, manifest, disk }, async ({ vm, sh, report, log }) => {
  await sh("test -w /proc/kw_what");
  await sh("cat > /tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile(pinPath)));
  await sh(`set -- ${target}\n${setup}`);
  const build = inBuildRoot(`cd /work/rspack; cargo build --locked --offline -p ${pkg} >/tmp/cargo.log 2>&1; echo $? > /tmp/cargo.done`);
  await sh(`rm -f /buildroot/tmp/cargo.done; (${build}) >/dev/null 2>&1 &`);
  await vm.fabric.stats({ hottest: 100 });
  const byKind = {}, byUnit = new Map(), series = [];
  let all = 0, named = 0;
  const started = performance.now();
  for (;;) {
    await delay(seconds * 1000);
    const stats = await vm.fabric.stats({ hottest: 100 });
    const total = {};
    let faults = 0;
    for (const side of [stats.primary, stats.secondary]) {
      faults += side.readFaults + side.writeFaults;
      for (const [page, reads, writes] of side.hottest) total[page] = (total[page] ?? 0) + reads + writes;
    }
    const top = Object.entries(total).map(([page, count]) => ({ page: Number(page), count })).sort((a, b) => b.count - a.count).slice(0, 25);
    const frames = top.flatMap(unit => Array.from({ length: perUnit }, (_, i) => unit.page * perUnit + i));
    const lines = frames.length ? (await sh(`for p in ${frames.join(" ")}; do echo $p > /proc/kw_what; cat /proc/kw_what; done`)).split("\n") : [];
    top.forEach((unit, u) => {
      const pages = lines.slice(u * perUnit, (u + 1) * perUnit);
      for (const line of pages) byKind[kind(line)] = (byKind[kind(line)] ?? 0) + unit.count / perUnit;
      const seen = byUnit.get(unit.page) ?? { page: unit.page, count: 0 };
      byUnit.set(unit.page, { ...seen, count: seen.count + unit.count, pages });
      named += unit.count;
    });
    all += faults;
    const done = await sh("cat /buildroot/tmp/cargo.done 2>/dev/null || true");
    series.push({ atSeconds: Math.round((performance.now() - started) / 1000), faults, top25: top.reduce((n, unit) => n + unit.count, 0) });
    log(`${series.at(-1).atSeconds}s: ${faults} fetch faults, ${Math.round(named / all * 100)}% named so far`);
    if (done !== "") {
      if (done !== "0") throw new Error(`cargo exited with ${done}: ${await sh("tail -5 /buildroot/tmp/cargo.log")}`);
      break;
    }
  }
  const share = count => Math.round(count / all * 1000) / 10;
  const kinds = Object.entries(byKind).map(([name, count]) => ({ name, share: share(count) })).sort((a, b) => b.share - a.share);
  const units = [...byUnit.values()].sort((a, b) => b.count - a.count).slice(0, 60).map(unit => ({ ...unit, address: "0x" + (unit.page * unitBytes).toString(16), share: share(unit.count) }));
  const { kernel, ...rest } = report();
  for (const k of kinds.slice(0, 25)) log(`${String(k.share).padStart(5)}%  ${k.name}`);
  console.log(JSON.stringify({ kernelSha256: kernel.sha256, ...rest, package: pkg, sampleSeconds: seconds, buildSeconds: series.at(-1).atSeconds,
    fetchFaults: all, namedShare: share(named), kinds, units, series }, null, 1));
});
