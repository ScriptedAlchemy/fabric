import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import test from "node:test";
import { defaultMemoryFloorMiB, hostMemorySampler, linuxAvailableMemoryMiB, parseCgroupFileCache, parseMeminfo, parseVmStat } from "@fabric/provider/host-memory";

const cgroupSkip = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "-p", "MemoryMax=1G", "true"]).status !== 0 && "needs a systemd user session";
const fixture = name => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("Linux reads MemAvailable from /proc/meminfo", () => {
  assert.equal(parseMeminfo(fixture("meminfo.txt")), 14_520);
  assert.equal(parseMeminfo("MemFree:  4096 kB\n"), undefined);
  assert.equal(parseMeminfo("MemAvailable:\t0 kB\n"), 0);
});

test("a driver's reclaimable pool does not count as memory a guest can have", () => {
  // A GB10 host after inference: MemAvailable counted 95417 MiB that only a driver shrinker releases.
  assert.equal(parseMeminfo(fixture("meminfo-driver-pool.txt")), 22_191);
  const plain = "MemAvailable: 8192 kB\nKReclaimable: 2048 kB\nSReclaimable: 2048 kB\n";
  assert.equal(parseMeminfo(plain), 8);
  assert.equal(parseMeminfo("MemAvailable: 8192 kB\nKReclaimable: 2048 kB\n"), 8);
  assert.equal(parseMeminfo("MemAvailable: 8192 kB\nKReclaimable: 9216 kB\nSReclaimable: 0 kB\n"), 0);
});

test("a cgroup limit caps Linux available memory for guests and peer lanes alike", () => {
  const meminfo = fixture("meminfo.txt");
  assert.equal(linuxAvailableMemoryMiB(meminfo, 0, 0), 14_520);
  assert.equal(linuxAvailableMemoryMiB(meminfo, 8 * 2 ** 30, 3 * 2 ** 30, 0), 3072);
  assert.equal(linuxAvailableMemoryMiB(meminfo, 64 * 2 ** 30, 60 * 2 ** 30, 0), 14_520);
  assert.equal(linuxAvailableMemoryMiB("MemFree:  4096 kB\n", 8 * 2 ** 30, 2 ** 30), undefined);
});

test("file cache in a limited cgroup counts as available, up to the limit", () => {
  const meminfo = fixture("meminfo.txt"), gib = 2 ** 30;
  const stat = `anon 1048576\nfile 5368709120\nshmem 1073741824\ninactive_anon 4096\nactive_anon 8192\ninactive_file ${3 * gib}\nactive_file ${gib}\nunevictable 0\n`;
  assert.equal(parseCgroupFileCache(stat), 4 * gib);
  assert.equal(parseCgroupFileCache(""), 0);
  assert.equal(linuxAvailableMemoryMiB(meminfo, 8 * gib, 3 * gib, parseCgroupFileCache(stat)), 7168);
  assert.equal(linuxAvailableMemoryMiB(meminfo, 8 * gib, 6 * gib, parseCgroupFileCache(stat)), 8192);
  assert.equal(linuxAvailableMemoryMiB(meminfo, 64 * gib, 60 * gib, 4 * gib), 14_520);
  assert.equal(linuxAvailableMemoryMiB(meminfo, 0, 0, 4 * gib), 14_520);
});

test("a cgroup that fills its memory with file cache still reports it available", { skip: cgroupSkip }, () => {
  const script = `
    import { readFileSync, writeFileSync } from "node:fs";
    import { availableMemory } from "node:process";
    import { readHostAvailableMemoryMiB } from "@fabric/provider/host-memory";
    writeFileSync(process.argv[1], Buffer.alloc(256 * 2 ** 20, 1)); readFileSync(process.argv[1]);
    console.log(JSON.stringify([Math.floor(availableMemory() / 2 ** 20), readHostAvailableMemoryMiB()]));`;
  const directory = mkdtempSync(new URL("./.cgroup-cache-", import.meta.url).pathname);
  try {
    const [node, ours] = JSON.parse(execFileSync("systemd-run", ["--user", "--scope", "--quiet", "-p", "MemoryMax=1G", process.execPath,
      "--input-type=module", "-e", script, `${directory}/file`], { encoding: "utf8", cwd: new URL("..", import.meta.url).pathname }));
    assert.ok(ours - node >= 200, `Node counts ${node} MiB, the provider ${ours} MiB`);
    assert.ok(ours < 1024);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("macOS available memory uses free, inactive and purgeable pages", () => {
  const sample = fixture("vm-stat.txt");
  assert.equal(parseVmStat(sample), 15_832);
  assert.equal(parseVmStat(sample.replace("16384 bytes", "4096 bytes")), 3958);
  assert.equal(parseVmStat(sample.replace("Pages inactive", "Other pages")), undefined);
});

test("the default floor is one GiB or five percent of the effective memory limit, rounded up", () => {
  assert.equal(defaultMemoryFloorMiB(8 * 2 ** 30), 1024);
  assert.equal(defaultMemoryFloorMiB(121 * 2 ** 30), 6196);
});

test("a burst uses one host memory sample and the sampler refreshes at 250 ms", t => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  let reads = 0;
  let available = 1536;
  const sample = hostMemorySampler(() => { reads++; return available; });
  assert.equal(sample().availableMiB, 1536);
  available = 1024;
  now += 249;
  for (let i = 0; i < 24; i++) assert.equal(sample().availableMiB, 1536);
  assert.equal(reads, 1);
  now++;
  assert.equal(sample().availableMiB, 1024);
  assert.equal(reads, 2);
  now += 250;
  available = NaN;
  assert.equal(sample().availableMiB, undefined);
});
