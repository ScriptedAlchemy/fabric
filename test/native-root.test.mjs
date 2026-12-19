import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { probeNativeJob, runNativeJob } from "@fabric/guest/native-job";
import { cachedRootSource, RootArchiveError, prepareContainerRoot, prepareRoot } from "@fabric/guest/root-image";
import { busyboxRoot, cpioFile, tar } from "./root-tar.mjs";
import { readCurrentNativeImage } from "./native-image-check.mjs";

readCurrentNativeImage();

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
  await using root = await prepareRoot(archive, { cacheDir: join(directory, "roots") });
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
  await using root = await prepareRoot(archive, { cacheDir: join(directory, "roots") });
  assert.equal(await inspect(root.image, "find many -type f | wc -l"), "60000\n");
});

vm("a second use of an archive is a cache hit that builds nothing, and a replaced archive is built again", async t => {
  const directory = await scratch(t);
  const archive = join(directory, "root.tar"), cacheDir = join(directory, "roots");
  await writeFile(archive, tar([{ path: "version", data: "one\n" }]));
  let builds = 0;
  const prepare = () => prepareRoot(archive, { cacheDir, onBuild: () => { builds++; } });
  await using first = await prepare();
  assert.equal(first.cache, "miss");
  assert.ok(first.buildMs > 0);
  const built = await stat(first.image);
  await using second = await prepare();
  assert.deepEqual([second.sha256, second.cache], [first.sha256, "hit"]);
  assert.notEqual(second.image, first.image, "each consumer owns its link");
  assert.equal((await stat(second.image)).ino, built.ino);
  assert.equal(builds, 1);
  const kept = await stat(first.image);
  assert.deepEqual([kept.ino, kept.mtimeMs], [built.ino, built.mtimeMs]);

  await writeFile(archive, tar([{ path: "version", data: "two\n" }]));
  await utimes(archive, new Date(), new Date(Date.now() + 5000));
  await using replaced = await prepare();
  assert.equal(replaced.cache, "miss");
  assert.equal(replaced.sha256, digest(await readFile(archive)));
  assert.notEqual(replaced.sha256, first.sha256);
  assert.equal(await inspect(replaced.image, "cat version"), "two\n");
  assert.equal(await inspect(first.image, "cat version"), "one\n");
  await first[Symbol.asyncDispose]();
  await assert.rejects(stat(first.image), { code: "ENOENT" });
  assert.equal(await inspect(second.image, "cat version"), "one\n");
  assert.equal((await readdir(cacheDir)).filter(name => /^[a-f0-9]{64}$/.test(name)).length, 2, "both images still have live leases");
});

test("local and container root lookups refuse a linked image inside a disk cache", { skip: !probe.available ? probe.reason : process.platform !== "linux" && "needs KVM" }, async t => {
  const directory = await scratch(t);
  const memory = await mkdtemp("/dev/shm/fabric-root-leaf-");
  t.after(() => rm(memory, { recursive: true, force: true }));
  const archive = join(directory, "root.tar");
  await writeFile(archive, tar([{ path: "version", data: "one\n" }]));
  for (const container of [false, true]) {
    const cacheDir = join(directory, container ? "container" : "local");
    const prepare = () => container ? prepareContainerRoot("sha256:" + "a".repeat(64), "linux/arm64", "test",
      path => copyFile(archive, path), { cacheDir }) : prepareRoot(archive, { cacheDir });
    await using first = await prepare();
    assert.equal(first.cache, "miss");
    const [key] = (await readdir(cacheDir)).filter(name => /^[a-f0-9]{64}$/.test(name));
    const entry = join(cacheDir, key), leaf = join(entry, "root.img");
    const target = join(memory, key), bytes = (await stat(first.image)).size;
    await writeFile(target, "");
    await truncate(target, bytes);
    await rm(leaf);
    await symlink(target, leaf);
    if (!container) assert.equal(await cachedRootSource(archive, cacheDir), undefined);
    await using replacement = await prepare();
    assert.equal(replacement.cache, "miss");
    assert.equal((await stat(target)).blocks, 0);
    assert.equal(await inspect(first.image, "cat version"), "one\n");
    assert.equal(await inspect(replacement.image, "cat version"), "one\n");
  }
});

vm("two processes that use a new archive at once build one image between them", async t => {
  const directory = await scratch(t);
  const archive = join(directory, "root.tar"), cacheDir = join(directory, "roots");
  await writeFile(archive, tar([{ path: "version", data: "one\n" }]));
  const script = `import { prepareRoot } from "@fabric/guest/root-image";
    import { stat } from "node:fs/promises";
    await using root = await prepareRoot(${JSON.stringify(archive)}, { cacheDir: ${JSON.stringify(cacheDir)} });
    console.log(JSON.stringify({ cache: root.cache, sha256: root.sha256, ino: String((await stat(root.image, { bigint: true })).ino) }));`;
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script])).stdout);
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(result => result.cache).sort(), ["hit", "miss"]);
  assert.equal(results[0].ino, results[1].ino);
  assert.equal(results[0].sha256, results[1].sha256);
  const [entry] = (await readdir(cacheDir)).filter(name => !name.endsWith(".lock"));
  assert.match(entry, /^[a-f0-9]{64}$/);
  assert.equal(await inspect(join(cacheDir, entry, "root.img"), "cat version"), "one\n");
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
  await using root = await prepareRoot(archive, { cacheDir });
  assert.equal(root.cache, "miss");
  assert.equal(await inspect(root.image, "cat version"), "one\n");
  assert.equal((await readdir(cacheDir)).filter(name => /^[a-f0-9]{64}$/.test(name)).length, 1);
});

/** A root image built from the BusyBox root, in a cache directory that lasts for one test. */
async function busyboxImage(t, extra) {
  const directory = await scratch(t);
  const archive = join(directory, "root.tar"), cacheDir = join(directory, "roots");
  const busybox = cpioFile(gunzipSync(await readFile(join(probe.imageDir, "initramfs.cpio.gz"))), "bin/busybox");
  await writeFile(archive, busyboxRoot(busybox, extra));
  const root = await prepareRoot(archive, { cacheDir });
  t.after(() => root[Symbol.asyncDispose]());
  return { directory, archive, cacheDir, root };
}

vm("a job with a root runs the root's command as the root's user, in its directory, on an overlay", async t => {
  const { root } = await busyboxImage(t);
  const lines = async (script, options) => {
    const result = await runNativeJob("sh", ["-c", script], { root, ...options });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString().trimEnd().split("\n");
  };
  assert.deepEqual(await lines(`id -u; id -g; id -G; pwd; echo "$HOME"; echo "$PATH"; tool; cat /etc/os-release /etc/hosts /proc/self/cgroup
grep ' / / ' /proc/self/mountinfo | cut -d' ' -f6,9; stat -c %a / /dev/shm /tmp; ls /dev/pts/ptmx /sys/fs/cgroup/cgroup.controllers`,
  { user: "dev", cwd: "/work" }), [
    "1000", "1000", "1000", "/work", "/home/dev", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "tool ran",
    "ID=fabric-test-root", "127.0.0.1 localhost", "::1 localhost", "0::/",
    "rw,relatime overlay", "755", "1777", "1777", "/dev/pts/ptmx", "/sys/fs/cgroup/cgroup.controllers",
  ]);
  const identity = 'echo "$(id -u):$(id -g) $HOME"';
  assert.deepEqual(await lines(identity), ["0:0 /root"]);
  assert.deepEqual(await lines(identity, { user: 1001 }), ["1001:2002 /srv/odd"]);
  assert.deepEqual(await lines(identity, { user: 4242 }), ["4242:4242 /"]);
  assert.deepEqual(await lines(identity, { user: "dev:7", env: { HOME: "/elsewhere" } }), ["1000:7 /elsewhere"]);
  await assert.rejects(runNativeJob("id", [], { root, user: "ghost" }), /user: the root has no user "ghost"; pass a numeric uid/);
  await assert.rejects(runNativeJob("id", [], { root, cwd: "/missing" }), /cwd: \/missing is not a directory in the guest/);

  const started = [];
  const direct = await runNativeJob("tool", [], { root, cpus: 2, onEvent: event => { if (event.type === "started") started.push(event); } });
  assert.equal(direct.stdout.toString(), "tool ran\n");
  assert.equal(direct.observed.onlineCpus, 2);
  assert.equal(typeof direct.rootMs, "number");
  assert.equal(started[0].rootMs, direct.rootMs);
  const plain = await runNativeJob("sh", ["-c", 'echo "$PATH ${HOME-unset}"; ls /init']);
  assert.equal(plain.stdout.toString(), "/bin unset\n/init\n");
  assert.equal(plain.rootMs, undefined);
});

// The root has no ip, udhcpc or resolver tools, and its resolv.conf is a dangling link, as in an image built for systemd-resolved.
vm("a direct job's root gets a default route and a resolver without its own network tools, and the image keeps its bytes", async t => {
  const { directory, root } = await busyboxImage(t, [{ path: "etc/resolv.conf", type: "symlink", mode: 0o777, target: "../run/systemd/resolve/stub-resolv.conf" }]);
  const shared = join(directory, "shared");
  await mkdir(shared);
  const before = digest(await readFile(root.image));
  const script = `while read -r device destination gateway rest; do
  if [ "$destination" = 00000000 ] && [ "$gateway" != 00000000 ]; then echo "$device"; fi
done < /proc/net/route
stat -c %F /etc/resolv.conf; grep '^nameserver' /etc/resolv.conf || true; ls /sys/class/net`;
  const network = async options => {
    const result = await runNativeJob("sh", ["-ec", script], { root, ...options });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString().trimEnd().split("\n");
  };
  assert.deepEqual(await network({}), ["symbolic link", "lo"]);
  assert.deepEqual(await network({ network: "isolated" }), ["symbolic link", "lo"]);
  const [device, kind, nameserver, ...interfaces] = await network({ network: "direct" });
  assert.match(device, /^(?!lo$)\S+$/);
  assert.equal(kind, "regular file");
  assert.match(nameserver, /^nameserver (?!127\.)\d+(?:\.\d+){3}$/);
  assert.deepEqual(interfaces.sort(), [device, "lo"].sort());
  for (const guest of ["/etc/resolv.conf", "/etc", "/"]) {
    await assert.rejects(network({ network: "direct", mounts: [{ host: shared, guest, readOnly: true }] }), error =>
      error instanceof TypeError && error.message === `Direct networking cannot mount ${guest}: it would cover /etc/resolv.conf`);
  }
  const [mountedDevice, mountedKind, mountedNameserver] = await network({ network: "direct",
    mounts: [{ host: shared, guest: "/etc/resolv.conf.d", readOnly: true }] });
  assert.match(mountedDevice, /^(?!lo$)\S+$/);
  assert.equal(mountedKind, "regular file");
  assert.match(mountedNameserver, /^nameserver (?!127\.)\d+(?:\.\d+){3}$/);
  assert.equal(digest(await readFile(root.image)), before);
});

vm("what a guest writes to its root goes to its work disk, more than its memory holds, and the image is the same bytes afterwards", async t => {
  const { root } = await busyboxImage(t);
  const before = digest(await readFile(root.image));
  const written = await runNativeJob("sh", ["-ec",
    "echo changed > /etc/os-release; rm /usr/local/bin/tool; touch /work/new; cat /etc/os-release; ls /work /usr/local/bin"], { root });
  assert.equal(written.stdout.toString(), "changed\n/usr/local/bin:\n\n/work:\nnew\n", written.stderr.toString());
  assert.equal(digest(await readFile(root.image)), before);
  const next = await runNativeJob("sh", ["-c", "cat /etc/os-release; ls /work /usr/local/bin"], { root });
  assert.equal(next.stdout.toString(), "ID=fabric-test-root\n/usr/local/bin:\ntool\n\n/work:\n");

  const line = "fabric root job line\n", bytes = 384 * 2 ** 20;
  const expected = createHash("sha256");
  for (let left = bytes; left > 0;) {
    const block = Buffer.from(line.repeat(4096)).subarray(0, left);
    expected.update(block);
    left -= block.length;
  }
  const large = await runNativeJob("sh", ["-ec", `awk '$3 == "tmpfs" { print "tmpfs", $2 }' /proc/mounts
yes 'fabric root job line' | head -c ${bytes} > /work/big; sha256sum /work/big | cut -d' ' -f1
df -k /work | awk 'NR == 2 { print $1, ($2 > 650000 && $2 <= 786432) }'`], { root, memoryMiB: 256, workDiskMiB: 768, timeoutMs: 300_000 });
  assert.equal(large.stdout.toString(), `tmpfs /dev/shm\n${expected.digest("hex")}\noverlay 1\n`, large.stderr.toString());
  assert.equal(digest(await readFile(root.image)), before);
});

vm("a host directory mounts inside the root, and a running guest keeps its image when the archive is replaced", async t => {
  const { directory, archive, cacheDir, root } = await busyboxImage(t, [{ path: "version", data: "one\n" }]);
  const shared = join(directory, "shared");
  await mkdir(shared);
  await writeFile(join(shared, "input"), "from the host\n");
  let waiting;
  const ready = new Promise(resolve => { waiting = resolve; });
  const running = runNativeJob("sh", ["-c", "cat /input/input; while [ ! -e /input/go ]; do sleep 0.05; done; cat /version"], {
    root, mounts: [{ host: shared, guest: "/input", readOnly: true }], onStdout: () => waiting(),
  });
  await Promise.race([ready, running]);
  const busybox = cpioFile(gunzipSync(await readFile(join(probe.imageDir, "initramfs.cpio.gz"))), "bin/busybox");
  await writeFile(archive, busyboxRoot(busybox, [{ path: "version", data: "two\n" }]));
  await utimes(archive, new Date(), new Date(Date.now() + 5000));
  await using replaced = await prepareRoot(archive, { cacheDir });
  assert.equal(replaced.cache, "miss");
  assert.equal(await inspect(root.image, "cat version"), "one\n");
  await writeFile(join(shared, "go"), "");
  assert.equal((await running).stdout.toString(), "from the host\none\n");
  assert.equal((await runNativeJob("cat", ["/version"], { root: replaced })).stdout.toString(), "two\n");
});
