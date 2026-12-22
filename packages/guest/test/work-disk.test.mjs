import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { checkWorkDiskTools, defaultWorkDiskMiB, openWorkDisks, parseWorkDiskMiB, pinWorkDisk, releaseWorkDisk, WorkDiskRefused, WorkDiskUnsupported } from "@fabric/guest/work-disk";

const MiB = 2 ** 20;
const size = 32;

async function unsupported() {
  if (process.platform !== "linux") return "needs a Linux host, where a work disk is allocated with fallocate and formatted with mkfs.ext4";
  const directory = await mkdtemp(join(tmpdir(), "fabric-work-probe-"));
  try {
    await checkWorkDiskTools();
    await openWorkDisks(directory);
    return undefined;
  } catch (error) {
    return `needs fallocate, mkfs.ext4 and a temporary directory on ext4 or XFS: ${error.message}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
const skip = await unsupported() ?? false;

async function store(t, options) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-work-disk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, disks: await openWorkDisks(directory, { floorBytes: 0, ...options }) };
}

async function images(directory) {
  return (await readdir(directory)).filter(name => name.endsWith(".img"));
}

function bounded(directory, capacity) {
  return () => {
    let used = 0;
    for (const name of readdirSync(directory)) used += statSync(join(directory, name)).blocks * 512;
    return capacity - used;
  };
}

test("work disk release preserves a replacement and can be repeated on the original", {
  skip: process.platform === "darwin" ? false : skip,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "disk.img");
  const moved = join(directory, "moved.img");
  const bytes = Buffer.alloc(4096, 1);
  const disk = { path, bytes: bytes.length, filesystem: { madeBy: "guest" } };
  await writeFile(path, bytes, { mode: 0o600 });
  await (await pinWorkDisk(disk)).file.close();
  // Linux unlinks immediately. On APFS a replacement can arrive while release opens the disk.
  const pending = process.platform === "darwin" ? releaseWorkDisk(disk) : undefined;
  renameSync(path, moved);
  writeFileSync(path, "replacement");
  await (pending ?? releaseWorkDisk(disk));
  assert.equal(await readFile(path, "utf8"), "replacement");
  assert.deepEqual(await readFile(moved), bytes);
  await rename(moved, path);
  await Promise.all([releaseWorkDisk(disk), releaseWorkDisk(disk)]);
  assert.deepEqual(await readdir(directory), []);
});

test("a work disk is a private file with every block allocated and the ext4 filesystem its host names", { skip }, async t => {
  const { directory, disks } = await store(t);
  const disk = await disks.allocate(size, t.signal);
  const info = await stat(disk.path);
  assert.equal(info.size, size * MiB);
  assert.equal(disk.bytes, size * MiB);
  assert.ok(info.blocks * 512 >= size * MiB, `${info.blocks * 512} allocated bytes`);
  assert.equal(info.mode & 0o777, 0o600);
  assert.deepEqual(await images(directory), [disk.path.slice(directory.length + 1)]);
  const file = await open(disk.path, "r");
  try {
    const superblock = Buffer.alloc(1024);
    await file.read(superblock, 0, 1024, 1024);
    assert.equal(superblock.readUInt16LE(0x38), 0xef53);
    const id = superblock.subarray(0x68, 0x78).toString("hex");
    assert.equal(`${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`, disk.filesystem.uuid);
    assert.equal(disk.filesystem.madeBy, "host");
    assert.ok(superblock.readUInt32LE(0x5c) & 0x4, "the filesystem has a journal");
    assert.equal(superblock.readUInt32LE(0x00), size * MiB / 8192);
    assert.ok(superblock.readUInt32LE(0x10) >= size * MiB / 8192 - 16, `${superblock.readUInt32LE(0x10)} free inodes`);
  } finally {
    await file.close();
  }
  await releaseWorkDisk(disk);
  await releaseWorkDisk(disk);
  assert.deepEqual(await images(directory), []);
});

test("a directory in memory cannot hold work disks", { skip }, async t => {
  const directory = await mkdtemp("/dev/shm/fabric-work-disk-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(openWorkDisks(directory), error => error instanceof WorkDiskUnsupported && /fabric-work-disk-\S+ is on tmpfs\. Put FABRIC_HOME on a local disk\./.test(error.message));
  assert.deepEqual(await readdir(directory), []);
});

test("live work disk capacity accounts for pending uploads and idle roots without allocating or reclaiming", {
  skip: process.platform === "darwin" ? false : skip,
}, async t => {
  const floorBytes = 100 * MiB;
  let free = floorBytes + size * MiB;
  let pending = 1;
  let reclaimable = 0;
  const { directory, disks } = await store(t, {
    floorBytes, freeBytes: () => free, pendingBytes: () => pending, reclaimableBytes: () => reclaimable,
    reclaim: () => assert.fail("discovery must leave the cache alone"),
  });
  assert.match(disks.admissionRefusal(size), /work disk needs 33554432 bytes.*33554431 available/);
  reclaimable = 1;
  assert.equal(disks.admissionRefusal(size), undefined);
  reclaimable = pending = 0;
  free--;
  assert.match(disks.admissionRefusal(size), /work disk needs/);
  free++;
  assert.equal(disks.admissionRefusal(size), undefined);
  assert.deepEqual(await images(directory), []);
});

test("a work disk that would cross the floor is refused before any file exists", { skip }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-work-disk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const disks = await openWorkDisks(directory, { floorBytes: 100 * MiB, freeBytes: () => 100 * MiB + size * MiB - 1 });
  await assert.rejects(disks.allocate(size, t.signal), error =>
    error instanceof WorkDiskRefused && error.needBytes === size * MiB && error.availableBytes === size * MiB - 1);
  assert.deepEqual(await readdir(directory), []);
});

test("a growing disk takes almost no host space until its guest writes, and needs room to grow in", { skip }, async t => {
  const { directory } = await store(t);
  const GiB = 2 ** 30;
  let free = 27 * GiB;
  const disks = await openWorkDisks(directory, { freeBytes: () => free });
  const disk = await disks.allocate(64 * 1024, t.signal, { grows: true });
  const { file } = await pinWorkDisk(disk);
  const info = await file.stat();
  await file.close();
  assert.equal(info.size, 64 * GiB);
  assert.ok(info.blocks * 512 < GiB / 4, `${info.blocks * 512} bytes are allocated`);
  await assert.rejects(pinWorkDisk({ ...disk, grows: undefined }), WorkDiskUnsupported);
  assert.equal(disks.growthRefusal(), undefined);
  free = 25 * GiB;
  assert.notEqual(disks.growthRefusal(), undefined);
  await assert.rejects(disks.allocate(64 * 1024, t.signal, { grows: true }), WorkDiskRefused);
  await releaseWorkDisk(disk);
  assert.deepEqual(await images(directory), []);
});

test("two growing guests share the room they start in, and hold none of it back from an ordinary disk", { skip }, async t => {
  const { directory } = await store(t);
  const GiB = 2 ** 30;
  // The disk floor and 17 GiB, less what the ordinary disk takes.
  const disks = await openWorkDisks(directory, { freeBytes: bounded(directory, 27 * GiB) });
  const growing = await Promise.all([1, 2].map(() => disks.allocate(64 * 1024, t.signal, { grows: true })));
  const ordinary = await disks.allocate(256, t.signal);
  await (await pinWorkDisk(ordinary)).file.close();
  for (const disk of [...growing, ordinary]) await releaseWorkDisk(disk);
});

/** A stand-in for the QEMU of a guest on `disk`, watched as runNativeJob does. */
async function watched(t, disk) {
  const { file, space } = await pinWorkDisk(disk);
  const [channel, vm] = duplexPair();
  const paused = Promise.withResolvers();
  const guest = { paused: paused.promise, ended: false };
  createInterface({ input: vm }).on("line", line => { if (JSON.parse(line).execute === "stop") paused.resolve(); });
  const unwatch = space.watch(file.fd, channel, { paused() {}, end() { guest.ended = true; } });
  t.after(async () => { unwatch(); await file.close(); });
  return guest;
}

test("space promised to a root upload is not a growing guest's to take", { skip, timeout: 20_000 }, async t => {
  const { directory } = await store(t);
  const GiB = 2 ** 30;
  let pending = 0;
  const disks = await openWorkDisks(directory, { freeBytes: () => 30 * GiB, pendingBytes: () => pending });
  const guest = await watched(t, await disks.allocate(1024, t.signal, { grows: true }));
  assert.equal(await Promise.race([guest.paused.then(() => "paused"), sleep(1_500, "running")]), "running");
  pending = 26 * GiB;
  await guest.paused;
  assert.notEqual(disks.growthRefusal(), undefined);
});

test("a growing guest's host removes idle files below its disk floor", { skip, timeout: 20_000 }, async t => {
  const { directory } = await store(t);
  const GiB = 2 ** 30;
  let free = 30 * GiB;
  const reclaimed = Promise.withResolvers();
  const disks = await openWorkDisks(directory, { freeBytes: () => free, reclaim: async () => { free = 30 * GiB; reclaimed.resolve(); } });
  const guest = await watched(t, await disks.allocate(1024, t.signal, { grows: true }));
  free = 8 * GiB;
  await reclaimed.promise;
  assert.equal(await Promise.race([guest.paused.then(() => "paused"), sleep(1_500, "running")]), "running");
});

test("a work disk directory removed under a growing guest ends neither the guest nor its provider", { skip, timeout: 20_000 }, async t => {
  const { directory } = await store(t);
  const disks = await openWorkDisks(directory);
  const disk = await disks.allocate(1024, t.signal, { grows: true });
  const guest = await watched(t, disk);
  await rm(directory, { recursive: true });
  assert.equal(await Promise.race([guest.paused.then(() => "paused"), sleep(1_500, "running")]), "running");
  assert.equal(guest.ended, false);
  assert.notEqual(disks.growthRefusal(), undefined, "it takes no more jobs");
});

test("two guests that ask together get the disks that fit, and the second waits for no release", { skip }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-work-disk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const disks = await openWorkDisks(directory, { floorBytes: 0, freeBytes: bounded(directory, size * MiB * 1.5) });
  const settled = await Promise.allSettled([disks.allocate(size, t.signal), disks.allocate(size, t.signal)]);
  assert.deepEqual(settled.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  const refused = settled.find(result => result.status === "rejected").reason;
  assert.ok(refused instanceof WorkDiskRefused, String(refused));
  assert.equal((await images(directory)).length, 1);
  await releaseWorkDisk(settled.find(result => result.status === "fulfilled").value);
  await releaseWorkDisk(await disks.allocate(size, t.signal));
});

test("bytes promised to a root upload count against a work disk, including an upload that starts meanwhile", { skip }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-work-disk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let pending = size * MiB;
  const disks = await openWorkDisks(directory, { floorBytes: 0, freeBytes: bounded(directory, size * MiB * 1.5), pendingBytes: () => pending });
  await assert.rejects(disks.allocate(size, t.signal), WorkDiskRefused);
  let readings = 0;
  const racing = await openWorkDisks(directory, { floorBytes: 0, freeBytes: bounded(directory, size * MiB * 1.5),
    pendingBytes: () => readings++ < 2 ? 0 : size * MiB });
  await assert.rejects(racing.allocate(size, t.signal), WorkDiskRefused);
  assert.deepEqual(await readdir(directory), []);
  pending = 0;
  await releaseWorkDisk(await disks.allocate(size, t.signal));
});

test("a work disk takes the place of idle cached files before it is refused", { skip }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-work-disk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let cached = size * MiB;
  const asked = [];
  const disks = await openWorkDisks(directory, { floorBytes: 0, freeBytes: () => bounded(directory, size * MiB * 1.5)() - cached,
    async reclaim(bytes) {
      asked.push(bytes);
      cached = 0;
    } });
  const disk = await disks.allocate(size, t.signal);
  assert.deepEqual(asked, [size * MiB]);
  await releaseWorkDisk(disk);
  await releaseWorkDisk(await disks.allocate(size, t.signal));
  assert.deepEqual(asked, [size * MiB]);
});

test("a cancelled allocation leaves no file", { skip }, async t => {
  const { directory, disks } = await store(t);
  const reason = new Error("cancelled by the test");
  await assert.rejects(disks.allocate(size, AbortSignal.abort(reason)), reason);
  const controller = new AbortController();
  const pending = disks.allocate(size, controller.signal);
  controller.abort(reason);
  await assert.rejects(pending);
  assert.deepEqual(await readdir(directory), []);
});

test("an allocation cancelled while it waits behind another ends at once, and the next one keeps its turn", { skip }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-work-disk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const holding = Promise.withResolvers(), proceed = Promise.withResolvers();
  let room = false;
  const disks = await openWorkDisks(directory, { floorBytes: 0, freeBytes: () => room ? bounded(directory, size * MiB * 3)() : 0,
    async reclaim() {
      holding.resolve();
      await proceed.promise;
      room = true;
    } });
  const first = disks.allocate(size, t.signal);
  await holding.promise;
  const leaving = new AbortController(), left = new Error("the job left");
  let ended;
  const waiting = disks.allocate(size, leaving.signal).catch(error => { ended = error; });
  const next = disks.allocate(size, t.signal);
  try {
    leaving.abort(left);
    await nextTurn();
    assert.equal(ended, left, "the cancelled allocation does not wait for the one ahead of it");
    assert.deepEqual(await images(directory), [], "and the one behind it has not jumped the one in progress");
  } finally {
    proceed.resolve();
    await Promise.allSettled([first, waiting, next]);
  }
  const made = await Promise.all([first, next]);
  assert.deepEqual((await images(directory)).sort(), made.map(disk => disk.path.slice(directory.length + 1)).sort());
  await Promise.all(made.map(releaseWorkDisk));
});

test("a process killed with a disk in hand leaves a file the next process removes, and nothing else is touched", { skip }, async t => {
  const { directory } = await store(t);
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `
    import { openWorkDisks } from "@fabric/guest/work-disk";
    const disks = await openWorkDisks(process.argv[1], { floorBytes: 0 });
    const disk = await disks.allocate(${size}, new AbortController().signal);
    process.stdout.write(disk.path + "\\n");
    setInterval(() => {}, 1000);
  `, directory], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => owner.kill("SIGKILL"));
  const [line] = await once(owner.stdout, "data");
  const abandoned = line.toString().trim();
  assert.equal((await stat(abandoned)).size, size * MiB);
  const disks = await openWorkDisks(directory, { floorBytes: 0 });
  const mine = await disks.allocate(size, t.signal);
  t.after(() => releaseWorkDisk(mine));
  await writeFile(join(directory, "staged-root.img"), "kept");
  await writeFile(join(directory, "notes.txt"), "kept");

  await openWorkDisks(directory, { floorBytes: 0 });
  assert.equal((await stat(abandoned)).size, size * MiB);

  owner.kill("SIGKILL");
  await once(owner, "close");
  await openWorkDisks(directory, { floorBytes: 0 });
  await assert.rejects(stat(abandoned), { code: "ENOENT" });
  assert.deepEqual((await readdir(directory)).sort(), [mine.path.slice(directory.length + 1), "notes.txt", "staged-root.img"].sort());
});

test("a work disk's size is an integer of at least 16 MiB, from the caller or FABRIC_WORK_DISK_MIB", t => {
  const saved = process.env.FABRIC_WORK_DISK_MIB;
  t.after(() => {
    if (saved === undefined) delete process.env.FABRIC_WORK_DISK_MIB;
    else process.env.FABRIC_WORK_DISK_MIB = saved;
  });
  delete process.env.FABRIC_WORK_DISK_MIB;
  assert.equal(defaultWorkDiskMiB(), 8192);
  process.env.FABRIC_WORK_DISK_MIB = "256";
  assert.equal(defaultWorkDiskMiB(), 256);
  for (const bad of ["15", "1.5", "-64", "many", ""]) {
    assert.throws(() => parseWorkDiskMiB(bad, "--work-disk-mib"), /--work-disk-mib must be an integer of at least 16/);
  }
  process.env.FABRIC_WORK_DISK_MIB = "8";
  assert.throws(() => defaultWorkDiskMiB(), /FABRIC_WORK_DISK_MIB/);
});

test("work disks go to the directory a link names, and a link into memory is refused", { skip }, async t => {
  const { directory } = await store(t);
  const real = join(directory, "real"), alias = join(directory, "alias"), memory = await mkdtemp("/dev/shm/fabric-work-alias-");
  t.after(() => rm(memory, { recursive: true, force: true }));
  await mkdir(real);
  await symlink(real, alias);
  const disks = await openWorkDisks(alias, { floorBytes: 0 });
  assert.equal(disks.directory, await realpath(real));
  const disk = await disks.allocate(size, t.signal);
  assert.equal(disk.path.startsWith(await realpath(real)), true);
  await releaseWorkDisk(disk);
  await rm(alias);
  await symlink(memory, alias);
  await assert.rejects(openWorkDisks(alias), WorkDiskUnsupported);
  assert.deepEqual(await readdir(memory), []);
});

async function withDiskTool(t, directory, tool, script) {
  const bin = join(directory, "bin");
  await mkdir(bin);
  await writeFile(join(bin, tool), script, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = bin + ":" + path;
  t.after(() => { process.env.PATH = path; });
}

for (const change of ["before allocation", "while queued", "during reclaim"]) {
  test("a replaced work disk directory is refused " + change, { skip }, async t => {
    const { directory: root } = await store(t);
    const directory = join(root, "disks");
    const memory = await mkdtemp("/dev/shm/fabric-work-swap-");
    t.after(() => rm(memory, { recursive: true, force: true }));
    const marker = join(root, "attempted");
    await withDiskTool(t, root, "fallocate", `#!/bin/sh
if [ "$1" = --version ]; then exec /usr/bin/fallocate "$@"; fi
stat -Lf -c '%t' -- "$3" > ${JSON.stringify(marker)}
stat -L -c '%s %b' -- "$3" >> ${JSON.stringify(marker)}
exit 1
`);
    const replace = async () => {
      await rename(directory, join(root, "original"));
      await symlink(memory, directory);
    };
    let reclaims = 0;
    const disks = await openWorkDisks(directory, { floorBytes: 0,
      freeBytes: () => change === "during reclaim" && reclaims === 0 ? 0 : size * MiB,
      async reclaim() { reclaims++; await replace(); },
    });
    let allocation;
    if (change === "while queued") {
      const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
      const blocker = await openWorkDisks(join(root, "blocker"), { floorBytes: 0, freeBytes: () => 0,
        async reclaim() { entered.resolve(); await proceed.promise; },
      });
      const blocked = assert.rejects(blocker.allocate(size, t.signal), WorkDiskRefused);
      await entered.promise;
      allocation = disks.allocate(size, t.signal).catch(error => error);
      try { await replace(); }
      finally { proceed.resolve(); await blocked; }
    } else {
      if (change === "before allocation") await replace();
      allocation = disks.allocate(size, t.signal).catch(error => error);
    }
    const result = await allocation;
    const attempt = await readFile(marker, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    assert.equal(attempt, undefined, "fallocate reached filesystem type, size and blocks: " + attempt);
    assert.ok(result instanceof WorkDiskUnsupported, String(result));
    assert.equal(reclaims, change === "during reclaim" ? 1 : 0);
    assert.deepEqual(await readdir(memory), []);
  });
}

for (const tool of ["fallocate", "mkfs.ext4"]) {
  test("a replacement work disk survives " + tool, { skip }, async t => {
    const { directory, disks } = await store(t);
    const realTool = tool === "fallocate" ? "/usr/bin/fallocate" : "/usr/sbin/mkfs.ext4";
    await withDiskTool(t, directory, tool, `#!/bin/bash
set -eu
cd -- ${JSON.stringify(directory)}
files=(*.img)
test "\${#files[@]}" = 1
mv -- "\${files[0]}" detached
printf replacement > "\${files[0]}"
exec ${realTool} "$@"
`);
    const result = await disks.allocate(size, t.signal).catch(error => error);
    const names = await images(directory);
    assert.equal(names.length, 1);
    const occupant = join(directory, names[0]);
    assert.equal((await stat(occupant)).size, "replacement".length);
    assert.equal(await readFile(occupant, "utf8"), "replacement");
    assert.ok(result instanceof WorkDiskUnsupported, String(result));
  });
}

test("cancelling a blocked fallocate reaps it and removes the work disk", { skip }, async t => {
  const { directory, disks } = await store(t);
  await withDiskTool(t, directory, "fallocate", `#!${process.execPath}
const { writeFileSync, renameSync } = require("node:fs");
writeFileSync(${JSON.stringify(join(directory, "starting"))}, String(process.pid));
renameSync(${JSON.stringify(join(directory, "starting"))}, ${JSON.stringify(join(directory, "started"))});
setInterval(() => {}, 30_000);
`);
  const controller = new AbortController();
  const changes = watch(directory, { signal: t.signal });
  const entered = (async () => {
    for await (const { filename } of changes) if (filename === "started") return Number(await readFile(join(directory, filename), "utf8"));
  })();
  const allocation = disks.allocate(size, controller.signal);
  try {
    const pid = await Promise.race([entered, allocation.then(() => assert.fail("the tool did not block"))]);
    controller.abort(new Error("allocation cancelled"));
    await assert.rejects(allocation);
    await assert.rejects(stat("/proc/" + pid), { code: "ENOENT" });
    assert.deepEqual(await images(directory), []);
  } finally {
    controller.abort();
    await allocation.catch(() => {});
    await changes.return();
  }
});

test("two allocators on one filesystem take turns, so a guest and a root builder that ask together both get what fits", { skip }, async t => {
  const { directory } = await store(t);
  const free = bounded(directory, size * MiB * 1.5);
  const [first, second] = [await openWorkDisks(directory, { floorBytes: 0, freeBytes: free }), await openWorkDisks(directory, { floorBytes: 0, freeBytes: free })];
  const settled = await Promise.allSettled([first.allocate(size, t.signal), second.allocate(size, t.signal)]);
  assert.deepEqual(settled.map(result => result.status), ["fulfilled", "rejected"]);
  assert.ok(settled[1].reason instanceof WorkDiskRefused, String(settled[1].reason));
  assert.equal((await images(directory)).length, 1);
});

test("a host that cannot run fallocate or mkfs.ext4 has no work disks, which is a storage failure", { skip }, async t => {
  const { directory } = await store(t);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  for (const tool of ["fallocate", "mkfs.ext4"]) {
    const shims = join(directory, `without-${tool}`);
    await mkdir(shims);
    await writeFile(join(shims, tool), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
    process.env.PATH = `${shims}:${path}`;
    await assert.rejects(openWorkDisks(join(directory, "disks")), error =>
      error instanceof WorkDiskUnsupported && error.message.includes(`${tool} `) && /Install util-linux and e2fsprogs/.test(error.message));
  }
  process.env.PATH = path;
  await releaseWorkDisk(await (await openWorkDisks(join(directory, "disks"), { floorBytes: 0 })).allocate(size, t.signal));
});

test("a work disk that cannot be unlinked is reported and its owner's cleanup goes on", { skip: skip || (process.getuid?.() === 0 && "root unlinks anything") }, async t => {
  const { directory, disks } = await store(t);
  const disk = await disks.allocate(size, t.signal);
  const warned = once(process, "warning");
  await chmod(directory, 0o500);
  try {
    await releaseWorkDisk(disk);
    const [warning] = await warned;
    assert.match(warning.message, /Could not remove the work disk/);
    assert.equal(warning.cause.code, "EACCES");
  } finally {
    await chmod(directory, 0o700);
  }
  await releaseWorkDisk(disk);
  assert.deepEqual(await images(directory), []);
});
