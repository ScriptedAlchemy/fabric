// Which pages do two members fight over? One guest over two local endpoints
// (unix transport). After boot it reads the 100 hottest pages of each pager
// over three short phases and names what lives on each from the kernel's link
// map: a section symbol for the static image, or the page's distance past it.
//   idle     nothing runs for five seconds
//   one      one small CPU-bound job per primary CPU, pinned to the primary
//   two      the same number of jobs per CPU, unpinned over both members
//   node demos/fabric/hot-pages.mjs <kernel.wasm> <kernel.map> <static AArch64 pin> [manifest]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";

const [first, ...rest] = process.argv.slice(2);
const leaf = first === "leaf";
const [kernelPath, mapPath, pinPath, manifest] = leaf ? [process.env.HOT_PAGES_KERNEL] : [first, ...rest];
const source = (leaf ? process.env.HOT_PAGES_MANIFEST : manifest) ?? "dist/node/mf-manifest.json";
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({ name: leaf ? "hot_pages_leaf" : "hot_pages_primary", plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const machine = await federation.loadRemote("unkernel_remote/machine");
const kernel = new Uint8Array(await readFile(kernelPath));
const log = message => process.stderr.write(`${message}\n`);
const memoryMiB = 1536, perMember = Number(process.env.CPUS_PER_MEMBER ?? 8), cpus = 2 * perMember;
const policy = { placement: process.env.PLACEMENT ?? "numa" };

if (leaf) {
  await machine.join({ kernel, fabric: { transport: { kind: "unix", directory: rest[0] }, maxMemoryMiB: memoryMiB, policy, log } });
  process.exit(0);
}
if (!kernelPath || !mapPath || !pinPath) throw new TypeError("usage: hot-pages.mjs <kernel.wasm> <kernel.map> <pin> [manifest]");
const pin = new Uint8Array(await readFile(pinPath));
// The pager's unit, 64 KiB on macOS and on the 64 KiB-page Sparks: sixteen 4 KiB guest pages.
const hostPage = Number(process.env.FABRIC_PAGE_BYTES ?? 65536);
// /proc/kpageflags bits worth naming for a 4 KiB guest page.
const kinds = [[10, "free"], [26, "pagetable"], [7, "slab"], [12, "anon"], [11, "mmap"], [5, "lru"], [32, "reserved"], [20, "nopage"]];

// Data symbols of the link map, by address: "addr off size ... symbol" rows whose address is a number.
const symbols = [];
for (const line of (await readFile(mapPath, "utf8")).split("\n")) {
  const m = /^\s*([0-9a-f]+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+(\S.*)$/.exec(line);
  if (!m) continue;
  const address = parseInt(m[1], 16), size = parseInt(m[2], 16), name = m[3].trim();
  if (address >= 0x10000 && size && !name.includes(":(") && !name.startsWith(".")) symbols.push({ address, size, name });
}
symbols.sort((a, b) => a.address - b.address);
const imageEnd = symbols.reduce((end, s) => Math.max(end, s.address + s.size), 0);
// The largest few symbols that overlap a page, most bytes first.
function named(page, pageBytes) {
  const from = page * pageBytes, to = from + pageBytes;
  if (from >= imageEnd) return [`+${((from - imageEnd) / 1048576).toFixed(1)} MiB past the image`];
  return symbols.filter(s => s.address < to && s.address + s.size > from)
    .map(s => ({ name: s.name, bytes: Math.min(to, s.address + s.size) - Math.max(from, s.address) }))
    .sort((a, b) => b.bytes - a.bytes).slice(0, 6).map(s => `${s.name}:${s.bytes}`);
}

const jobs = `for j in $(seq $1); do
  awk -v j=$j 'BEGIN { for (i = 0; i < 20000; i++) a[i] = i * j; for (r = 0; r < 1; r++) for (i = 0; i < 20000; i++) s += a[i] % 7; print j, s }' > /tmp/out$j &
done; wait`;
const work = await mkdtemp(join(tmpdir(), "uk-hot-"));
const directory = join(work, "leaf");
await mkdir(directory, { mode: 0o700 });
const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "leaf", directory],
  { env: { ...process.env, HOT_PAGES_KERNEL: resolve(kernelPath), HOT_PAGES_MANIFEST: entry }, stdio: ["ignore", "inherit", "inherit"] });
try {
  const vm = await machine.boot({ kernel, cpus, memoryMiB, fabric: {
    transport: { kind: "unix", directory }, primaryCpus: perMember, policy, jit: process.env.GUEST_JIT !== "0", bootTimeoutMs: 600_000, log } });
  try {
    const sh = async (command, input) => {
      const result = await vm.exec("sh", ["-ec", command], { timeout: 600_000, input });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout.trim();
    };
    await sh("cat > /tmp/pin && chmod +x /tmp/pin", pin);
    await sh("cat > /tmp/jobs.sh", jobs);
    const pageBytes = Number(await sh("getconf PAGESIZE 2>/dev/null || echo 4096")), mask = ((1 << perMember) - 1).toString(16);
    const phases = {};
    await vm.fabric.stats({ hottest: 100 });
    for (const [name, command] of [["idle", "sleep 5"], ["one", `/tmp/pin ${mask} sh /tmp/jobs.sh ${perMember}`], ["two", `sh /tmp/jobs.sh ${cpus}`]]) {
      const started = performance.now();
      await sh(command);
      const seconds = Math.round((performance.now() - started) / 10) / 100;
      const stats = await vm.fabric.stats({ hottest: 100 });
      const total = {}, faults = { reads: 0, writes: 0 };
      for (const side of [stats.primary, stats.secondary]) {
        faults.reads += side.readFaults; faults.writes += side.writeFaults;
        for (const [page, reads, writes] of side.hottest) {
          total[page] ??= { page, reads: 0, writes: 0 };
          total[page].reads += reads; total[page].writes += writes;
        }
      }
      const all = faults.reads + faults.writes;
      // What each 4 KiB guest page of a hot fabric page is, right after the phase.
      const kindsOf = async page => {
        const hex = await sh(`dd if=/proc/kpageflags bs=8 skip=${page * hostPage / pageBytes} count=${hostPage / pageBytes} 2>/dev/null | hexdump -v -e '8/1 "%02x" " "'`);
        return hex.split(" ").filter(Boolean).map(bytes => {
          const flags = BigInt("0x" + bytes.match(/../g).reverse().join(""));
          return kinds.filter(([bit]) => flags >> BigInt(bit) & 1n).map(([, name]) => name).join("+") || "kernel";
        });
      };
      const top = Object.values(total).sort((a, b) => b.reads + b.writes - a.reads - a.writes).slice(0, 25);
      phases[name] = { seconds, ...faults, hostPageBytes: hostPage, guestPageBytes: pageBytes,
        top25Share: all ? Math.round(top.reduce((n, p) => n + p.reads + p.writes, 0) / all * 1000) / 10 : 0,
        top: top.map(p => ({ ...p, share: Math.round((p.reads + p.writes) / all * 1000) / 10, holds: named(p.page, hostPage) })) };
      for (const p of phases[name].top.slice(0, 8)) if (p.page * hostPage >= imageEnd) p.guestPages = await kindsOf(p.page);
      log(`${name}: ${seconds}s ${all} faults, top 25 pages ${phases[name].top25Share}%`);
    }
    console.log(JSON.stringify({ policy, guest: { cpus, perMember, memoryMiB, transport: "unix" }, imageEnd, phases }, null, 1));
  } finally { await vm.stop(); }
} finally {
  await new Promise(done => child.exitCode !== null ? done() : (child.once("exit", done), setTimeout(() => child.kill(), 5000)));
  await rm(work, { recursive: true, force: true });
}
