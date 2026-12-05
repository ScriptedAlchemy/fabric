// What a two-member guest is doing, read from its two pagers and from inside
// the guest. local-pair.mjs creates the one pagerMeter of a pair; measure(),
// the PAIR_LIVE sampler and the profiling scripts all read through it.
//
// vm.fabric.stats() resets the fault counts and the hot units on every call,
// so a second caller would silently take faults from the first. The meter is
// the only caller: every read adds its faults to running totals and its hot
// units to every open window, and a window reports what happened since it
// was opened or last taken, however many other windows read in between.

// The pager's unit on macOS and on the 64 KiB-page Sparks: sixteen 4 KiB guest pages.
export const unitBytes = 65536;
export const pagesPerUnit = unitBytes / 4096;
const sides = ["primary", "secondary"];
// Counters the pagers keep for their lifetime; fault counts and hot units reset on each read.
const lifetime = ["waited", "waitNs", "wireBytesSent", "wireBytesReceived"];
const sum = (stats, key) => sides.reduce((n, side) => n + Number(stats[side]?.[key] ?? 0), 0);

/** The one owner of `read`, which is vm.fabric.stats. */
export function pagerMeter(read) {
  const totals = Object.fromEntries([...lifetime, "readFaults", "writeFaults", "primaryFaults", "secondaryFaults"].map(key => [key, 0]));
  const windows = new Set();
  let queue = Promise.resolve();
  // Reads run one at a time, and `then` runs before the next one starts.
  function poll(offsets, then) {
    const job = queue.then(async () => {
      const stats = await read({ hottest: 100, ...((offsets || [...windows].some(w => w.offsets)) && { faultOffsets: true }) });
      for (const key of lifetime) totals[key] = sum(stats, key);
      totals.readFaults += sum(stats, "readFaults");
      totals.writeFaults += sum(stats, "writeFaults");
      // A fault is counted by the member whose CPU took it, so this says which machine is fetching.
      for (const side of sides) totals[`${side}Faults`] += Number(stats[side]?.readFaults ?? 0) + Number(stats[side]?.writeFaults ?? 0);
      for (const w of windows) w.add(stats);
      return then();
    });
    queue = job.catch(() => {});
    return job;
  }
  function window(offsets) {
    let base = { ...totals }, units, histograms;
    const clear = () => { units = sides.map(() => new Map()); histograms = sides.map(() => undefined); };
    clear();
    const w = { offsets, add(stats) {
      sides.forEach((side, s) => {
        for (const [page, reads, writes] of stats[side]?.hottest ?? []) {
          const row = units[s].get(page) ?? [page, 0, 0];
          row[1] += reads; row[2] += writes;
          units[s].set(page, row);
        }
        if (offsets) histograms[s] = addOffsets(histograms[s], stats[side]?.faultOffsets);
      });
    } };
    // Counts since the window opened or was last taken: lifetime counters as
    // differences, faults as sums, each side's hot units hottest first, and
    // `at`, the performance.now() of the read that ended them.
    const cut = () => {
      const result = Object.fromEntries(Object.keys(totals).map(key => [key, totals[key] - base[key]]));
      result.hottest = units.map(side => [...side.values()].sort((a, b) => b[1] + b[2] - a[1] - a[2] || a[0] - b[0]));
      if (offsets) result.faultOffsets = histograms;
      result.at = performance.now();
      base = { ...totals };
      clear();
      return result;
    };
    windows.add(w);
    return { take: () => poll(offsets, cut), close: () => poll(offsets, () => { windows.delete(w); return cut(); }) };
  }
  return {
    /** Open a window at a fresh read. `faultOffsets` keeps the pagers' offset histograms on while it is open. */
    open: ({ faultOffsets = false } = {}) => poll(faultOffsets, () => window(faultOffsets)),
    totals: () => ({ ...totals }),
  };
}

// Offset histograms of successive reads of one side, summed bucket by bucket.
function addOffsets(into, next) {
  if (next === undefined) return into;
  if (next === null || into === null) return null;
  if (!into) return { ...next, rows: next.rows.map(row => [...row]) };
  const rows = new Map(into.rows.map(row => [`${row[0]}:${row[1]}`, row]));
  for (const [page, offset, reads, writes, fetches] of next.rows) {
    const row = rows.get(`${page}:${offset}`);
    if (row) { row[2] += reads; row[3] += writes; row[4] += fetches; } else rows.set(`${page}:${offset}`, [page, offset, reads, writes, fetches]);
  }
  return { ...into, dropped: into.dropped + next.dropped, unattributedFetches: into.unattributedFetches + next.unattributedFetches,
    fetches: into.fetches + next.fetches, rows: [...rows.values()] };
}

/** Both sides' hot units of a window's counts as one list, hottest first; `bySide` is each member's faults on the unit. */
export function hotUnits(counts) {
  const units = new Map();
  for (const [s, side] of counts.hottest.entries()) for (const [page, reads, writes] of side) {
    const unit = units.get(page) ?? { page, reads: 0, writes: 0, faults: 0, bySide: [0, 0] };
    unit.reads += reads; unit.writes += writes; unit.faults += reads + writes; unit.bySide[s] += reads + writes;
    units.set(page, unit);
  }
  return [...units.values()].sort((a, b) => b.faults - a.faults || a.page - b.page);
}

/**
 * What /proc/kw_what says a 4 KiB page holds, short enough to add up:
 * "stack pid 71 comm rustc cpu 3" -> "stack rustc"; "file wda ino 12 libfoo.rlib" -> "file wda .rlib";
 * slab caches and the rest keep their line.
 */
export function kind(line) {
  if (line.startsWith("stack ")) return "stack " + (/comm (\S+)/.exec(line)?.[1] ?? "?");
  if (line.startsWith("file ")) {
    const [, fs, , , name = ""] = line.split(" ");
    const dot = name.lastIndexOf(".");
    return `file ${fs} ${dot > 0 ? name.slice(dot) : name || "(unnamed)"}`;
  }
  return line.startsWith("kernel") ? "kernel (unnamed)" : line;
}

/** How many of a unit's pages hold each kind, most first. */
export function holds(pages) {
  const counts = {};
  for (const line of pages) counts[kind(line)] = (counts[kind(line)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

/** Add each named unit's faults to `into` by kind, split evenly over its sixteen pages. */
export function addKinds(into, units) {
  for (const unit of units) for (const line of unit.pages ?? []) into[kind(line)] = (into[kind(line)] ?? 0) + unit.faults / pagesPerUnit;
  return into;
}

/** Percent of `all`, one decimal. */
export const share = (count, all) => all ? Math.round(count / all * 1000) / 10 : 0;

/** A by-kind table as shares of `all` faults, largest first. */
export const kindShares = (byKind, all) => Object.entries(byKind).map(([name, count]) => ({ name, share: share(count, all) })).sort((a, b) => b.share - a.share);

/** user + nice + system jiffies per member, from the per-CPU lines of /proc/stat. */
export const memberJiffies = (statLines, perMember) => statLines.split("\n").filter(line => /^cpu\d/.test(line)).reduce((total, line) => {
  const [name, user, nice, system] = line.split(/\s+/);
  total[Number(name.slice(3)) < perMember ? 0 : 1] += Number(user) + Number(nice) + Number(system);
  return total;
}, [0, 0]);

/**
 * Look inside the guest in one shell after a window was taken: CPU time per
 * member, /proc/kwmove and, on a kernel with /proc/kw_what, what each page of
 * the `top` hottest units of `counts` holds now. `sh` runs one guest shell line.
 */
export async function lookInside(counts, sh, { top = 10, perMember }) {
  const units = hotUnits(counts).slice(0, top);
  const frames = units.flatMap(unit => Array.from({ length: pagesPerUnit }, (_, i) => unit.page * pagesPerUnit + i));
  // Shell builtins only: a fork on a two-member guest faults across members,
  // and a cat per page made one sample take seconds under load.
  const output = await sh(["while read -r l; do case $l in cpu[0-9]*) echo \"$l\";; esac; done < /proc/stat",
    "echo @kwmove", "[ ! -r /proc/kwmove ] || while read -r l; do echo \"$l\"; done < /proc/kwmove", "echo @what",
    ...(frames.length ? [`[ ! -w /proc/kw_what ] || for p in ${frames.join(" ")}; do echo $p > /proc/kw_what; read -r l < /proc/kw_what; echo "$l"; done`] : [])].join("\n"));
  const [stat, kwmove, what = ""] = output.split(/^@kwmove$|^@what$/m).map(part => part.trim());
  const pages = what ? what.split("\n") : [];
  if (pages.length) units.forEach((unit, u) => { unit.pages = pages.slice(u * pagesPerUnit, (u + 1) * pagesPerUnit); });
  return { ...counts, units, busy: memberJiffies(stat, perMember),
    kwmove: Object.fromEntries([...kwmove.matchAll(/(\w+) (\d+)/g)].map(([, key, value]) => [key, Number(value)])) };
}
