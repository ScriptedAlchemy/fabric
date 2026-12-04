// Which pages do two members fight over? One guest over two local endpoints
// (unix transport). After boot it reads the 100 hottest pages of each pager
// over three short phases and names what lives on each from the kernel's link
// map: a section symbol for the static image, or the page's distance past it.
//   idle     nothing runs for five seconds
//   one      one small CPU-bound job per guest CPU, all pinned to the primary's CPUs
//   two      the same jobs unpinned over both members
// Both job phases do the same work and must print the same digest. The page
// kinds are read after a phase ends, so they show what a unit holds then, not
// necessarily what it held while it was hot; the phases also share one boot.
//   node demos/fabric/hot-pages.mjs <kernel.wasm> <kernel.map> <static AArch64 pin> [manifest]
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
  // The largest few symbols that overlap a unit, most bytes first.
  const named = (page, pageBytes) => {
    const from = page * pageBytes, to = from + pageBytes;
    if (from >= imageEnd) return [`+${((from - imageEnd) / 1048576).toFixed(1)} MiB past the image`];
    return symbols.filter(s => s.address < to && s.address + s.size > from)
      .map(s => ({ name: s.name, bytes: Math.min(to, s.address + s.size) - Math.max(from, s.address) }))
      .sort((a, b) => b.bytes - a.bytes).slice(0, 6).map(s => `${s.name}:${s.bytes}`);
  };
  return { imageEnd, named };
}

await withPair({ self: import.meta.url, kernelPath, manifest }, async ({ sh, measure, report, masks, cpus, log }) => {
  if (!mapPath || !pinPath) throw new TypeError("usage: hot-pages.mjs <kernel.wasm> <kernel.map> <pin> [manifest]");
  const { imageEnd, named } = await loadSymbols(mapPath);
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
  for (const [name, command, work] of [["idle", 'sleep 5; echo idle | sha256sum | cut -d" " -f1', "idle"],
    ["one", `/tmp/pin ${masks.primary} sh /tmp/jobs.sh ${cpus}`, "jobs"], ["two", `sh /tmp/jobs.sh ${cpus}`, "jobs"]]) {
    const { hottest, ...measured } = await measure(name, command, { work, hottest: 100 });
    const total = {};
    for (const [page, reads, writes] of hottest) {
      total[page] ??= { page, reads: 0, writes: 0 };
      total[page].reads += reads; total[page].writes += writes;
    }
    const all = measured.readFaults + measured.writeFaults;
    const top = Object.values(total).sort((a, b) => b.reads + b.writes - a.reads - a.writes).slice(0, 25);
    phases[name] = { ...measured, reads: measured.readFaults, writes: measured.writeFaults,
      top25Share: all ? Math.round(top.reduce((n, p) => n + p.reads + p.writes, 0) / all * 1000) / 10 : 0,
      top: top.map(p => ({ ...p, share: Math.round((p.reads + p.writes) / all * 1000) / 10, holds: named(p.page, unitBytes) })) };
    for (const p of phases[name].top.slice(0, 8)) if (p.page * unitBytes >= imageEnd) p.guestPages = await kindsOf(p.page);
    log(`${name}: ${measured.seconds}s ${all} faults, top 25 pages ${phases[name].top25Share}%`);
  }
  const { kernel, ...rest } = report();
  console.log(JSON.stringify({ kernelSha256: kernel.sha256, ...rest, imageEnd, phases }, null, 1));
});
