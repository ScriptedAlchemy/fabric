import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, statfs, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { blockDeviceBacking, deviceNumber, diskBacking, DiskBackingError, overlayMount, requireDisk, showsDiskBacking } from "@fabric/guest/disk-backing";

const skip = process.platform === "linux" ? false : "needs Linux, whose sysfs and mount table are the evidence";
const overlay = 0x794c7630n;

async function directories(t) {
  const disk = await realpath(await mkdtemp(join(tmpdir(), "fabric-backing-")));
  const memory = await mkdtemp("/dev/shm/fabric-backing-");
  t.after(() => Promise.all([disk, memory].map(path => rm(path, { recursive: true, force: true }))));
  return { disk, memory };
}

test("a directory on this host's disk is a disk, and a link into memory is memory at its real path", { skip }, async t => {
  const { disk, memory } = await directories(t);
  const backing = await diskBacking(disk);
  assert.deepEqual({ where: backing.where, kind: backing.kind }, { where: disk, kind: "disk" }, JSON.stringify(backing));
  const alias = join(disk, "alias");
  await symlink(memory, alias);
  assert.deepEqual(await diskBacking(alias), { where: memory, filesystem: "tmpfs", kind: "memory", why: `${memory} is on tmpfs` });
  await requireDisk(disk, "Root images");
  await assert.rejects(requireDisk(alias, "Root images"), error => error instanceof DiskBackingError && error.backing.kind === "memory" &&
    error.message === `Root images are kept on disk, and ${memory} is on tmpfs. Put FABRIC_HOME on a local disk.`);
  await assert.rejects(diskBacking(join(disk, "missing")), { code: "ENOENT" });
});

test("a filesystem that is neither memory nor a known disk filesystem is unverified, and is refused as such", { skip }, async () => {
  const backing = await diskBacking("/proc");
  assert.equal(backing.kind, "unverified");
  assert.match(backing.why, /^\/proc is on a filesystem of type 0x9fa0, which is not a known disk filesystem$/);
  await assert.rejects(requireDisk("/proc", "Staged files"), error => error instanceof DiskBackingError && error.backing.kind === "unverified" &&
    /^Staged files are kept on disk, and nothing shows that they would be: \/proc is on a filesystem of type 0x9fa0/.test(error.message));
});

test("only Linux shows where a filesystem keeps its files, so no other platform's type numbers are read as Linux's", () => {
  assert.equal(showsDiskBacking("linux"), true);
  for (const platform of ["darwin", "win32", "freebsd"]) assert.equal(showsDiskBacking(platform), false, platform);
});

function overlaid(mounts) {
  const mounted = path => Object.keys(mounts).some(mount => path === mount || path.startsWith(`${mount}/`));
  const escape = path => path.replace(/[ \t\n,\\]/g, character => `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`);
  const table = Object.entries(mounts).map(([mount, options], index) =>
    `${40 + index} 36 0:${31 + index} / ${escape(mount)} rw,relatime shared:20 - overlay overlay rw,lowerdir=/lower${options}`).join("\n");
  return { filesystemType: async path => mounted(path) ? overlay : (await statfs(path, { bigint: true })).type, mountinfo: async () => table,
    upper: path => `,upperdir=${escape(path)},workdir=/work` };
}

test("an unrelated same-name upper path does not prove an overlay is on disk", { skip }, async t => {
  const { disk } = await directories(t);
  const merged = join(disk, "merged"), namesake = join(disk, "up per,a");
  await mkdir(merged);
  await mkdir(namesake);
  await writeFile(join(merged, "lower-only"), "lower file");
  const evidence = overlaid({ [merged]: overlaid({}).upper(namesake) });
  const backing = await diskBacking(merged, evidence);
  assert.equal(backing.kind, "unverified", JSON.stringify(backing));
  await assert.rejects(requireDisk(merged, "Staged files", evidence), DiskBackingError);
});

test("an overlay whose writable directory cannot be found from here is unverified, never a disk", { skip }, async t => {
  const { disk } = await directories(t);
  const merged = join(disk, "merged");
  await mkdir(merged);
  const { upper } = overlaid({});
  for (const name of ["/nowhere/overlay/diff", "relative", disk, merged]) {
    const evidence = overlaid({ [merged]: upper(name) });
    const expected = (await diskBacking(merged, evidence));
    assert.equal(expected.kind, "unverified");
    assert.ok(expected.why.includes(name) && expected.why.includes("does not identify the live writable directory"));
  }
  const unnamed = await diskBacking(merged, overlaid({ [merged]: "" }));
  assert.equal(unnamed.kind, "unverified");
  assert.match(unnamed.why, /does not name its writable directory/);
  const denied = { ...overlaid({ [merged]: upper(disk) }), mountinfo: async () => { throw Object.assign(new Error("no mount table"), { code: "EACCES" }); } };
  const backing = await diskBacking(merged, denied);
  assert.equal(backing.kind, "unverified");
  assert.match(backing.why, /mount table cannot be read \(EACCES\)$/);
});

test("same-name loop paths and missing slave evidence cannot verify disk backing", { skip }, async t => {
  const { disk, memory } = await directories(t);
  const empty = join(memory, "empty"), alias = join(disk, "host-image");
  await writeFile(empty, "");
  await symlink(empty, alias);
  const here = deviceNumber((await stat(disk, { bigint: true })).dev);
  const sys = await sysfs(t, [
    { number: here, path: "pci0000:00/nvme/nvme0/nvme0n1" },
    { number: "7:4", path: "virtual/block/loop4", files: { "loop/backing_file": disk + "/deleted.img (deleted)\n" } },
    { number: "7:5", path: "virtual/block/loop5", files: { "loop/backing_file": disk + "/absent.img\n" } },
    { number: "7:6", path: "virtual/block/loop6", files: { "loop/backing_file": alias + "\n" } },
    { number: "253:9", path: "virtual/block/dm-9" },
    { number: "259:9", path: "pci0000:00/nvme/nvme9/nvme9n1" },
  ]);
  await rm(join(sys, "devices/pci0000:00/nvme/nvme9/nvme9n1/slaves"), { recursive: true });
  const loopIdentity = async () => here + " 0";
  const results = await Promise.all(["7:4", "7:5", "7:6", "253:9", "259:9"].map(device => blockDeviceBacking(device, { sys, loopIdentity })));
  assert.deepEqual(results.map(result => result.kind), Array(5).fill("unverified"), JSON.stringify(results));
});

// Lines in the form of /proc/self/mountinfo: id parent major:minor root mountpoint options... - fstype source superoptions.
const mountinfo = [
  "30 36 0:27 / /sys rw,nosuid shared:7 - sysfs sysfs rw",
  "40 36 0:31 / /work rw,relatime shared:20 - overlay overlay rw,lowerdir=/a:/b,upperdir=/var/lib/snapshots/1/fs,workdir=/var/lib/snapshots/1/work",
  "42 40 0:33 / /work/sp\\040ace rw shared:22 - overlay overlay rw,upperdir=/upper/with\\040space,workdir=/w",
  "43 40 0:34 / /work/escaped rw shared:23 - overlay overlay rw,relatime,lowerdir=/l,upperdir=/var/lib/sn\\054ap/fs,workdir=/w",
  "44 40 0:35 / /work/literal rw shared:24 - overlay overlay rw,upperdir=/var/back\\134040slash,workdir=/w",
  "45 40 0:36 / /work/twice rw shared:25 - overlay overlay rw,upperdir=/first,workdir=/w",
  "46 45 0:37 / /work/twice rw shared:26 - overlay overlay rw,upperdir=/second,workdir=/w",
].join("\n");

test("an overlay's writable directory is read from the mount that covers the path, the nearest and the latest", () => {
  const upper = path => overlayMount(mountinfo, path)?.upper;
  assert.deepEqual(overlayMount(mountinfo, "/work/a/b"), { mount: "/work", root: "/", upper: "/var/lib/snapshots/1/fs" });
  assert.equal(upper("/work"), "/var/lib/snapshots/1/fs");
  assert.equal(upper("/work/sp ace/x"), "/upper/with space", "mount options escape spaces");
  assert.equal(overlayMount(mountinfo, "/work/sp ace/x").mount, "/work/sp ace");
  assert.equal(upper("/work/escaped"), "/var/lib/sn,ap/fs", "an escaped comma in an upper path is a comma");
  assert.equal(upper("/work/literal"), "/var/back\\040slash", "a literal backslash is not read as the start of the escape that follows it");
  assert.equal(upper("/work/twice/x"), "/second", "a mount over a mount point hides the one beneath it");
  assert.equal(overlayMount(mountinfo, "/elsewhere"), undefined);
  assert.equal(overlayMount(mountinfo, "/wor"), undefined, "a path prefix is not a mount");
});

async function sysfs(t, devices) {
  const sys = await mkdtemp(join(tmpdir(), "fabric-backing-sys-"));
  t.after(() => rm(sys, { recursive: true, force: true }));
  await mkdir(join(sys, "dev/block"), { recursive: true });
  for (const { number, path, files = {}, slaves = [] } of new Map(devices.map(device => [device.number, device])).values()) {
    const directory = join(sys, "devices", path);
    await mkdir(join(directory, "slaves"), { recursive: true });
    await writeFile(join(directory, "dev"), `${number}\n`);
    for (const [name, text] of Object.entries(files)) {
      await mkdir(join(directory, name, ".."), { recursive: true });
      await writeFile(join(directory, name), text);
    }
    for (const slave of slaves) await symlink(join(sys, "devices", slave), join(directory, "slaves", slave.split("/").at(-1)));
    await symlink(directory, join(sys, "dev/block", number));
  }
  return sys;
}

test("a block device is memory, a disk, or unverified by what sysfs shows beneath it, whatever filesystem it carries", { skip }, async t => {
  const { disk, memory } = await directories(t);
  const here = deviceNumber((await stat(disk, { bigint: true })).dev);
  const files = [join(memory, "disk.img"), join(disk, "disk.img")];
  await Promise.all(files.map(path => writeFile(path, "")));
  const loopIdentity = async name => {
    const info = await stat(files[name === "loop0" ? 0 : 1], { bigint: true });
    return deviceNumber(info.dev) + " " + info.ino;
  };
  const sys = await sysfs(t, [
    { number: here, path: "host/disk" },
    { number: "259:900", path: "pci0000:00/nvme/nvme0/nvme0n1" },
    { number: "259:902", path: "pci0000:00/nvme/nvme0/nvme0n1/nvme0n1p2", files: { partition: "2\n" } },
    { number: "1:0", path: "virtual/block/ram0" },
    { number: "251:0", path: "virtual/block/zram0" },
    { number: "7:0", path: "virtual/block/loop0", files: { "loop/backing_file": `${memory}/disk.img\n` } },
    { number: "7:1", path: "virtual/block/loop1", files: { "loop/backing_file": "\n" } },
    { number: "7:2", path: "virtual/block/loop2", files: { "loop/backing_file": `${disk}/disk.img\n` } },
    { number: "7:3", path: "virtual/block/loop3", files: { "loop/backing_file": "/nowhere/fabric-backing-test/disk.img (deleted)\n" } },
    { number: "253:0", path: "virtual/block/dm-0", slaves: ["pci0000:00/nvme/nvme0/nvme0n1/nvme0n1p2"] },
    { number: "253:1", path: "virtual/block/dm-1", slaves: ["pci0000:00/nvme/nvme0/nvme0n1/nvme0n1p2", "virtual/block/zram0"] },
    { number: "253:2", path: "virtual/block/dm-2", slaves: ["pci0000:00/nvme/nvme0/nvme0n1/nvme0n1p2", "virtual/block/loop2"] },
    { number: "253:3", path: "virtual/block/dm-3", slaves: ["virtual/block/loop1", "pci0000:00/nvme/nvme0/nvme0n1/nvme0n1p2"] },
    { number: "9:0", path: "virtual/block/md0", slaves: ["virtual/block/dm-1"] },
  ]);
  for (const device of ["259:900", "259:902", "253:0"]) assert.deepEqual(await blockDeviceBacking(device, { sys }), { kind: "disk" }, device);
  const expect = async (device, kind, why) => {
    const backing = await blockDeviceBacking(device, { sys, loopIdentity });
    assert.equal(backing.kind, kind, `${device}: ${JSON.stringify(backing)}`);
    assert.match(backing.kind === "disk" ? backing.unreservable : backing.why, why);
  };
  await expect("1:0", "memory", /ram0 is a memory device/);
  await expect("251:0", "memory", /zram0 is a memory device/);
  await expect("7:0", "memory", /loop0 is a loop device over .*disk\.img: .*disk\.img is on tmpfs/);
  await expect("253:1", "memory", /zram0 is a memory device/);
  await expect("9:0", "memory", /zram0 is a memory device/);
  await expect("7:2", "disk", /loop2 is a loop device over .*disk\.img, whose blocks cannot be reserved/);
  await expect("253:2", "disk", /loop2 is a loop device over/);
  await expect("7:1", "unverified", /loop1 has no live absolute backing file/);
  await expect("7:3", "unverified", /loop3 has no live absolute backing file/);
  await expect("253:3", "unverified", /loop1 has no live absolute backing file/);
  await expect("8:16", "unverified", /block device 8:16 is not in/);
  assert.equal((await blockDeviceBacking(here)).kind, "disk");
});
