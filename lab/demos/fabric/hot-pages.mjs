// Which pages do two members fight over? One guest over two local endpoints
// (unix transport). After boot it reads the 100 hottest pages of each pager
// over three short phases and names what lives on each from the kernel's link
// map: a section symbol for the static image, or the page's distance past it.
// Fault offsets name the static symbol at each four-byte bucket inside those
// pages, separately for reads, writes and received payloads.
//   idle     nothing runs for five seconds
//   one      one small CPU-bound job per guest CPU, all pinned to the primary's CPUs
//   two      the same jobs unpinned over both members
// Both job phases do the same work and must print the same digest. The page
// kinds are read after a phase ends, so they show what a unit holds then, not
// necessarily what it held while it was hot; the phases also share one boot.
//   node lab/demos/fabric/hot-pages.mjs <kernel.wasm> <kernel.map> <static AArch64 pin> [manifest]
import { readFile } from "node:fs/promises";
import { jobs } from "./independent-jobs.mjs";
import { unitBytes, withPair } from "./local-pair.mjs";

const [kernelPath, mapPath, pinPath, manifest] = process.argv.slice(2);
// /proc/kpageflags bits worth naming for a 4 KiB guest page.
const kinds = [[10, "free"], [26, "pagetable"], [7, "slab"], [12, "anon"], [11, "mmap"], [5, "lru"], [32, "reserved"], [20, "nopage"]];

// Data symbols of the link map, by address, and a namer for a unit. Loaded
// inside the run: the second endpoint is this same script without arguments.
async function loadSymbols(mapPath) {
  const symbols = [];
  for (const line of (await readFile(mapPath, "utf8")).split("\n")) {
    const m = /^\s*([0-9a-f]+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+(\S.*)$/.exec(line);
    if (!m) continue;
    const address = parseInt(m[1], 16), size = parseInt(m[2], 16), name = m[3].trim();
    if (address >= 0x10000 && size && !name.includes(":(") && !name.startsWith(".")) symbols.push({ address, size, name });
  }
  symbols.sort((a, b) => a.address - b.address);
  const imageEnd = symbols.reduce((end, s) => Math.max(end, s.address + s.size), 0);
  const segmentBytes = 4096, bySegment = new Map();
  for (const symbol of symbols) {
    for (let segment = Math.floor(symbol.address / segmentBytes); segment * segmentBytes < symbol.address + symbol.size; segment++) {
      const list = bySegment.get(segment);
      if (list) list.push(symbol); else bySegment.set(segment, [symbol]);
    }
  }
  // The smallest symbol covering a bucket is the one the access lands in.
  const at = (address, width) => {
    const candidates = (bySegment.get(Math.floor(address / segmentBytes)) ?? [])
      .filter(s => s.address < address + width && s.address + s.size > address);
    candidates.sort((a, b) => a.size - b.size || a.address - b.address);
    return candidates[0];
  };
  // The largest few symbols that overlap a unit, most bytes first.
  const named = (page, pageBytes) => {
    const from = page * pageBytes, to = from + pageBytes;
    if (from >= imageEnd) return [`+${((from - imageEnd) / 1048576).toFixed(1)} MiB past the image`];
    return symbols.filter(s => s.address < to && s.address + s.size > from)
      .map(s => ({ name: s.name, bytes: Math.min(to, s.address + s.size) - Math.max(from, s.address) }))
      .sort((a, b) => b.bytes - a.bytes).slice(0, 6).map(s => `${s.name}:${s.bytes}`);
  };
  return { imageEnd, named, at };
}

await withPair({ self: import.meta.url, kernelPath, manifest }, async ({ sh, measure, report, masks, cpus, log }) => {
  if (!mapPath || !pinPath) throw new TypeError("usage: hot-pages.mjs <kernel.wasm> <kernel.map> <pin> [manifest]");
  const { imageEnd, named, at } = await loadSymbols(mapPath);
  await sh("cat > /tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile(pinPath)));
  await sh("cat > /tmp/jobs.sh", jobs);
  const pageBytes = Number(await sh("getconf PAGESIZE 2>/dev/null || echo 4096"));
  // What each 4 KiB guest page of a unit is now. Read after a phase, so it
  // shows what the unit holds then, not necessarily what it held while hot.
  const kindsOf = async page => (await sh(`dd if=/proc/kpageflags bs=8 skip=${page * unitBytes / pageBytes} count=${unitBytes / pageBytes} 2>/dev/null | hexdump -v -e '8/1 "%02x" " "'`))
    .split(" ").filter(Boolean).map(bytes => {
      const flags = BigInt("0x" + bytes.match(/../g).reverse().join(""));
      return kinds.filter(([bit]) => flags >> BigInt(bit) & 1n).map(([, name]) => name).join("+") || "kernel";
    });
  const phases = {};
  const percent = (n, d) => d ? Math.round(n / d * 1000) / 10 : 0;
  for (const [name, command, work] of [["idle", 'sleep 5; echo idle | sha256sum | cut -d" " -f1', "idle"],
    ["one", `/tmp/pin ${masks.primary} sh /tmp/jobs.sh ${cpus}`, "jobs"], ["two", `sh /tmp/jobs.sh ${cpus}`, "jobs"]]) {
    const { hottest, faultOffsets, ...measured } = await measure(name, command, { work, hottest: 100, faultOffsets: true });
    if (!Array.isArray(faultOffsets) || faultOffsets.some(side => !side?.rows)) throw new Error(`${name}: both endpoints must report exact fault offsets`);
    const [left, right] = faultOffsets;
    if (left.pageBytes !== unitBytes || right.pageBytes !== unitBytes || left.bucketBytes !== right.bucketBytes) {
      throw new Error(`${name}: fault offsets are not four-byte buckets of a ${unitBytes}-byte unit`);
    }
    const total = {};
    for (const [page, reads, writes] of hottest) {
      total[page] ??= { page, reads: 0, writes: 0 };
      total[page].reads += reads; total[page].writes += writes;
    }
    const buckets = new Map();
    for (const side of faultOffsets) for (const [page, offset, reads, writes, fetches] of side.rows) {
      const address = page * unitBytes + offset;
      const bucket = buckets.get(address) ?? { page, offset, reads: 0, writes: 0, fetches: 0 };
      bucket.reads += reads; bucket.writes += writes; bucket.fetches += fetches;
      buckets.set(address, bucket);
    }
    const all = measured.readFaults + measured.writeFaults;
    const fetches = faultOffsets.reduce((n, side) => n + side.fetches, 0);
    const bySymbol = new Map();
    let staticFaults = 0, staticFetches = 0;
    for (const page of Object.values(total)) if (page.page * unitBytes < imageEnd) staticFaults += page.reads + page.writes;
    for (const bucket of buckets.values()) {
      const address = bucket.page * unitBytes + bucket.offset;
      if (address >= imageEnd) continue;
      staticFetches += bucket.fetches;
      const symbol = at(address, left.bucketBytes);
      const key = symbol?.name ?? "unmapped static range";
      const row = bySymbol.get(key) ?? { symbol: key, reads: 0, writes: 0, fetches: 0 };
      row.reads += bucket.reads; row.writes += bucket.writes; row.fetches += bucket.fetches;
      bySymbol.set(key, row);
    }
    const symbols = [...bySymbol.values()].map(row => ({ ...row, fetchShare: percent(row.fetches, fetches),
      readShare: percent(row.reads, measured.readFaults), writeShare: percent(row.writes, measured.writeFaults) }))
      .sort((a, b) => b.fetches - a.fetches || b.writes - a.writes || b.reads - a.reads || a.symbol.localeCompare(b.symbol));
    const top = Object.values(total).sort((a, b) => b.reads + b.writes - a.reads - a.writes).slice(0, 25);
    phases[name] = { ...measured, reads: measured.readFaults, writes: measured.writeFaults, fetches,
      unattributedFetches: faultOffsets.reduce((n, side) => n + side.unattributedFetches, 0),
      dropped: faultOffsets.reduce((n, side) => n + side.dropped, 0),
      staticFaultShare: percent(staticFaults, all), staticFetchShare: percent(staticFetches, fetches),
      top25Share: percent(top.reduce((n, p) => n + p.reads + p.writes, 0), all),
      top: top.map(p => ({ ...p, share: percent(p.reads + p.writes, all), holds: named(p.page, unitBytes) })),
      symbols };
    for (const p of phases[name].top.slice(0, 8)) if (p.page * unitBytes >= imageEnd) p.guestPages = await kindsOf(p.page);
    const written = symbols.filter(s => s.writes).sort((a, b) => b.writes - a.writes).slice(0, 8)
      .map(s => `${s.symbol} w${s.writes}/r${s.reads}`).join(", ");
    log(`${name}: ${measured.seconds}s ${all} faults, ${fetches} fetches, static units ${phases[name].staticFaultShare}% of faults and ${phases[name].staticFetchShare}% of fetches`);
    if (written) log(`  written static symbols: ${written}`);
  }
  const { kernel, ...rest } = report();
  console.log(JSON.stringify({ kernelSha256: kernel.sha256, ...rest, imageEnd, phases }, null, 1));
});
