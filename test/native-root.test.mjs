import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { probeNativeJob, runNativeJob } from "@fabric/guest/native-job";
import { RootArchiveError, prepareRoot } from "@fabric/guest/root-image";
import { tar } from "./root-tar.mjs";

const probe = await probeNativeJob();
const vm = (name, run) => test(name, { skip: probe.available ? false : probe.reason, timeout: 300_000 }, run);
const digest = data => createHash("sha256").update(data).digest("hex");

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "native-root-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Run a BusyBox script in the image's own userland with a built root image mounted read-only at /mnt. */
async function inspect(image, script) {
  const result = await runNativeJob("sh", ["-ec", `mkdir /mnt; mount -t ext4 -o ro /dev/vda /mnt; cd /mnt\n${script}`],
    { disks: [{ host: image, serial: "inspect", readOnly: true }] });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString();
}

test("an archive that is missing, compressed, not a tar or cut short is refused before a guest starts", async t => {
  const directory = await scratch(t);
  const cacheDir = join(directory, "roots");
  const archive = tar([{ path: "etc", type: "dir" }, { path: "etc/hostname", data: "fabric\n" }]);
  const refused = async (name, bytes, message) => {
    if (bytes) await writeFile(join(directory, name), bytes);
    await assert.rejects(prepareRoot(join(directory, name), { cacheDir, onBuild: () => {} }), error => {
      assert.ok(error instanceof RootArchiveError, String(error));
      assert.match(error.message, message);
      return true;
    });
  };
  await refused("missing.tar", undefined, /Cannot read the root archive .*missing\.tar: ENOENT/);
  await refused("root.tar.gz", gzipSync(archive), /is gzip-compressed\. A root archive is an uncompressed tar, so decompress it first\./);
  await refused("notes.txt", Buffer.alloc(2048, "a"), /is not an uncompressed tar archive\./);
  await refused("empty.tar", Buffer.alloc(1024), /is not an uncompressed tar archive\./);
  await refused("short.tar", archive.subarray(0, 1024 + 3), /is truncated: it ends inside an entry\./);
  await refused("pax.tar", tar([{ path: "big-owner", pax: { uid: "4000000" } }]),
    /holds "big-owner" with a pax uid record, which the image builder cannot unpack\./);
  await refused(".", undefined, /is not a regular file/);
  assert.deepEqual((await readdir(cacheDir)).filter(name => !name.endsWith(".lock")), []);
});

const longDirectory = `data/${"long-".repeat(30)}name`;
const fidelity = [
  { path: "data", type: "dir" },
  { path: "data/owned.txt", mode: 0o640, uid: 1000, gid: 2000, data: "owned\n" },
  { path: "data/hard", type: "link", mode: 0o640, uid: 1000, gid: 2000, target: "data/owned.txt" },
  { path: "data/setuid", mode: 0o4755, data: "x" },
  { path: "data/named.txt", uid: 1234, gid: 1234, uname: "nobody", data: "n" },
  { path: "data/dir", type: "dir", mode: 0o750, uid: 1000, gid: 1000 },
  { path: "data/sym", type: "symlink", mode: 0o777, uid: 1000, gid: 2000, target: "owned.txt" },
  { path: "data/rootsym", type: "symlink", mode: 0o777, target: "owned.txt" },
  { path: `data/it's "quoted" $HOME`, type: "symlink", mode: 0o777, uid: 7, gid: 8, target: "owned.txt" },
  { path: longDirectory, type: "dir" },
  { path: `${longDirectory}/deep`, type: "symlink", mode: 0o777, uid: 3000, gid: 3001, target: "/data/owned.txt" },
  { path: "data/null", type: "char", mode: 0o666, major: 1, minor: 3 },
  { path: "data/pipe", type: "fifo", mode: 0o600, uid: 1000 },
];

vm("a built image keeps the archive's owners, modes, links, symlink owners, device node, FIFO and setuid bit", async t => {
  const directory = await scratch(t);
  const archive = join(directory, "root.tar");
  await writeFile(archive, tar(fidelity));
  const root = await prepareRoot(archive, { cacheDir: join(directory, "roots") });
  assert.equal(root.cache, "miss");
  assert.equal(root.sha256, digest(await readFile(archive)));
  const listed = await inspect(root.image, `ls -a | tr '\\n' ' '; echo
stat -c '%n|%F|%a|%u:%g|%h|%t:%T' data/owned.txt data/hard data/setuid data/named.txt data/dir data/sym data/rootsym data/it* data/long*/deep data/null data/pipe
readlink data/sym
readlink data/long*/deep
cat data/hard
[ data/hard -ef data/owned.txt ] && echo same-inode`);
  assert.deepEqual(listed.split("\n"), [
    ". .. data ",
    "data/owned.txt|regular file|640|1000:2000|2|0:0",
    "data/hard|regular file|640|1000:2000|2|0:0",
    "data/setuid|regular file|4755|0:0|1|0:0",
    "data/named.txt|regular file|644|1234:1234|1|0:0",
    "data/dir|directory|750|1000:1000|2|0:0",
    "data/sym|symbolic link|777|1000:2000|1|0:0",
    "data/rootsym|symbolic link|777|0:0|1|0:0",
    `data/it's "quoted" $HOME|symbolic link|777|7:8|1|0:0`,
    `${longDirectory}/deep|symbolic link|777|3000:3001|1|0:0`,
    "data/null|character special file|666|0:0|1|1:3",
    "data/pipe|fifo|600|1000:0|1|0:0",
    "owned.txt",
    "/data/owned.txt",
    "owned",
    "same-inode",
    "",
  ]);
});

vm("a built image has an inode for every entry of an archive of many small files", async t => {
  const directory = await scratch(t);
  const archive = join(directory, "root.tar");
  const entries = [];
  for (let group = 0; group < 60; group++) {
    entries.push({ path: `many/${group}`, type: "dir" });
    for (let file = 0; file < 1000; file++) entries.push({ path: `many/${group}/${file}` });
  }
  await writeFile(archive, tar([{ path: "many", type: "dir" }, ...entries]));
  const root = await prepareRoot(archive, { cacheDir: join(directory, "roots") });
  assert.equal(await inspect(root.image, "find many -type f | wc -l"), "60000\n");
});

vm("a second use of an archive is a cache hit that builds nothing, and a replaced archive is built again", async t => {
  const directory = await scratch(t);
  const archive = join(directory, "root.tar"), cacheDir = join(directory, "roots");
  await writeFile(archive, tar([{ path: "version", data: "one\n" }]));
  let builds = 0;
  const prepare = () => prepareRoot(archive, { cacheDir, onBuild: () => { builds++; } });
  const first = await prepare();
  assert.equal(first.cache, "miss");
  assert.ok(first.buildMs > 0);
  const built = await stat(first.image);
  const second = await prepare();
  assert.deepEqual(second, { image: first.image, sha256: first.sha256, cache: "hit" });
  assert.equal(builds, 1);
  const kept = await stat(first.image);
  assert.deepEqual([kept.ino, kept.mtimeMs], [built.ino, built.mtimeMs]);

  await writeFile(archive, tar([{ path: "version", data: "two\n" }]));
  await utimes(archive, new Date(), new Date(Date.now() + 5000));
  const replaced = await prepare();
  assert.equal(replaced.cache, "miss");
  assert.equal(replaced.sha256, digest(await readFile(archive)));
  assert.notEqual(replaced.sha256, first.sha256);
  assert.equal(await inspect(replaced.image, "cat version"), "two\n");
  await assert.rejects(stat(first.image), { code: "ENOENT" });
  assert.deepEqual(await readdir(cacheDir), [replaced.image.split("/").at(-2)]);
});

vm("two processes that use a new archive at once build one image between them", async t => {
  const directory = await scratch(t);
  const archive = join(directory, "root.tar"), cacheDir = join(directory, "roots");
  await writeFile(archive, tar([{ path: "version", data: "one\n" }]));
  const script = `import { prepareRoot } from "@fabric/guest/root-image";
    console.log(JSON.stringify(await prepareRoot(${JSON.stringify(archive)}, { cacheDir: ${JSON.stringify(cacheDir)} })));`;
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script])).stdout);
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(result => result.cache).sort(), ["hit", "miss"]);
  assert.equal(results[0].image, results[1].image);
  assert.equal(results[0].sha256, results[1].sha256);
  assert.deepEqual(await readdir(cacheDir), [results[0].image.split("/").at(-2)]);
  assert.equal(await inspect(results[0].image, "cat version"), "one\n");
});

vm("a build that was killed leaves nothing a later run mistakes for an image", async t => {
  const directory = await scratch(t);
  const archive = join(directory, "root.tar"), cacheDir = join(directory, "roots");
  await writeFile(archive, tar([{ path: "version", data: "one\n" }]));
  const builder = spawn(process.execPath, ["--input-type=module", "-e",
    `import { prepareRoot } from "@fabric/guest/root-image";
     await prepareRoot(${JSON.stringify(archive)}, { cacheDir: ${JSON.stringify(cacheDir)} });`], { stdio: "ignore" });
  const exited = new Promise(resolve => builder.once("exit", resolve));
  while (!(await readdir(cacheDir).catch(() => [])).some(name => name.endsWith(".partial"))) {
    assert.equal(builder.exitCode, null, "the builder finished before it could be killed");
    await sleep(5);
  }
  builder.kill("SIGKILL");
  await exited;
  assert.ok((await readdir(cacheDir)).some(name => name.endsWith(".lock")));
  const root = await prepareRoot(archive, { cacheDir });
  assert.equal(root.cache, "miss");
  assert.equal(await inspect(root.image, "cat version"), "one\n");
  assert.deepEqual(await readdir(cacheDir), [root.image.split("/").at(-2)]);
});
