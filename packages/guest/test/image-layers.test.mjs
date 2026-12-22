import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { flattenLayers } from "@fabric/guest/image-layers";
import { inspectRootArchive, RootArchiveError } from "@fabric/guest/root-image";
import { sha256 } from "../../../test/stand-in-registry.mjs";
import { tar } from "../../../test/root-tar.mjs";

const compressors = { gzip: gzipSync, zstd: zstdCompressSync, none: bytes => bytes };

async function flatten(t, layers, { compression = "gzip", maxBytes = 2 ** 30, workingDir, limits, change = bytes => bytes } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-layers-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = await Promise.all(layers.map(async (entries, index) => {
    const bytes = Buffer.isBuffer(entries) ? entries : tar(entries), path = join(directory, String(index));
    await writeFile(path, change(compressors[compression](bytes)));
    return { path, compression, diffId: sha256(bytes) };
  }));
  const flat = await flattenLayers(files, { signal: t.signal, maxBytes, workingDir, ...(limits && { limits }) });
  const output = join(directory, "flat.tar");
  await using file = await open(output, "wx");
  const root = await flat.write(file, t.signal);
  const archive = await readFile(output);
  assert.equal(archive.length, flat.archiveBytes, "the size is known before the archive is written");
  assert.deepEqual(root, await inspectRootArchive(output, t.signal), "the root builder reads the same digest, size and entries");
  return { archive, root, entries: list(archive) };
}

/** Path to [type, mode, owner, link target or contents], in archive order. */
function list(archive) {
  const entries = new Map();
  const text = (at, length) => archive.toString("latin1", at, at + length).replace(/\0.*$/s, "");
  let longName, longLink;
  for (let at = 0; archive[at];) {
    const type = text(at + 156, 1), size = Number.parseInt(text(at + 124, 12), 8);
    const data = archive.toString("latin1", at + 512, at + 512 + size);
    if (type === "L") longName = data.slice(0, -1);
    else if (type === "K") longLink = data.slice(0, -1);
    else {
      const owner = `${Number.parseInt(text(at + 108, 8), 8)}:${Number.parseInt(text(at + 116, 8), 8)}`;
      entries.set(longName ?? text(at, 100), [type, Number.parseInt(text(at + 100, 8), 8), owner, type === "0" ? data : longLink ?? text(at + 157, 100)]);
      longName = longLink = undefined;
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

test("layers merge as a container runtime merges them", async t => {
  const { entries, archive, root } = await flatten(t, [
    [
      { path: "./", type: "dir" },
      { path: "usr", type: "dir" }, { path: "usr/lib", type: "dir", mode: 0o700, uid: 7, gid: 8 }, { path: "lib", type: "symlink", mode: 0o777, target: "usr/lib" },
      { path: "usr/lib/a", data: "old a" }, { path: "usr/lib/b", data: "b" },
      { path: "gone", type: "dir" }, { path: "gone/deep", type: "dir" }, { path: "gone/deep/file", data: "x" },
      { path: "opaque", type: "dir" }, { path: "opaque/lower", data: "lower" }, { path: "opaque/sub", type: "dir" }, { path: "opaque/sub/lower", data: "lower" },
      { path: "first", data: "shared bytes" }, { path: "second", type: "link", target: "first" },
      { path: "becomes-file", type: "dir" }, { path: "becomes-file/child", data: "x" }, { path: "becomes-dir", data: "x" },
      { path: "null", type: "char", mode: 0o666, major: 1, minor: 3 },
    ],
    [
      { path: "usr/lib", type: "dir", mode: 0o755, uid: 1, gid: 2 },
      { path: "lib/a", data: "new a" },
      { path: ".wh.gone" },
      // A whiteout hides lower layers only, wherever it stands in its own layer.
      { path: "opaque", type: "dir" }, { path: "opaque/sub", type: "dir" }, { path: "opaque/sub/upper", data: "upper" }, { path: "opaque/upper", data: "upper" }, { path: "opaque/.wh..wh..opq" },
      { path: "first", data: "replaced" },
      { path: "becomes-file", data: "file" }, { path: "becomes-dir", type: "dir" }, { path: "becomes-dir/child", data: "child" },
    ],
  ], { workingDir: "/srv/app" });
  assert.deepEqual(Object.fromEntries(entries), {
    "becomes-dir": ["5", 0o755, "0:0", ""], "becomes-dir/child": ["0", 0o644, "0:0", "child"],
    "becomes-file": ["0", 0o644, "0:0", "file"],
    first: ["0", 0o644, "0:0", "replaced"], second: ["0", 0o644, "0:0", "shared bytes"],
    lib: ["2", 0o777, "0:0", "usr/lib"], null: ["3", 0o666, "0:0", ""],
    opaque: ["5", 0o755, "0:0", ""], "opaque/sub": ["5", 0o755, "0:0", ""], "opaque/sub/upper": ["0", 0o644, "0:0", "upper"], "opaque/upper": ["0", 0o644, "0:0", "upper"],
    srv: ["5", 0o755, "0:0", ""], "srv/app": ["5", 0o755, "0:0", ""],
    usr: ["5", 0o755, "0:0", ""], "usr/lib": ["5", 0o755, "1:2", ""], "usr/lib/a": ["0", 0o644, "0:0", "new a"], "usr/lib/b": ["0", 0o644, "0:0", "b"],
  });
  assert.equal(root.sha256, sha256(archive));
});

test("hard links, long names and every compression survive, and the same layers give the same archive", async t => {
  const long = `${"directory/".repeat(12)}file`;
  const layer = [
    { path: "kept", mode: 0o4755, uid: 3, gid: 4, data: "k".repeat(1000) }, { path: "again", type: "link", target: "kept" },
    { path: long, data: "long" }, { path: "far", type: "symlink", mode: 0o777, target: "", pax: { linkpath: `/${long}` } }, { path: "empty" },
  ];
  const results = [];
  for (const compression of ["gzip", "zstd", "none"]) results.push(await flatten(t, [layer], { compression }));
  const [{ entries, archive }] = results;
  assert.deepEqual(entries.get("again"), ["0", 0o4755, "3:4", "k".repeat(1000)]);
  assert.deepEqual(entries.get("kept"), ["1", 0o4755, "3:4", "again"], "one name carries the bytes and the other links to it");
  assert.deepEqual(entries.get(long), ["0", 0o644, "0:0", "long"]);
  assert.deepEqual(entries.get("far"), ["2", 0o777, "0:0", `/${long}`]);
  assert.deepEqual(entries.get("empty"), ["0", 0o644, "0:0", ""]);
  for (const other of results) assert.deepEqual(other.archive, archive);
});

test("a damaged, unsafe or oversized layer is refused", async t => {
  const file = [{ path: "file", data: "x".repeat(4096) }];
  const refused = (layers, options, message) => assert.rejects(flatten(t, layers, options), error => error instanceof RootArchiveError && message.test(error.message));
  await refused([file], { change: bytes => bytes.subarray(0, bytes.length - 12) }, /Image layer 1 cannot be unpacked/);
  await refused([file], { change: () => gzipSync(tar([{ path: "other" }])) }, /does not match its digest/);
  await refused([tar(file).subarray(0, 1024)], {}, /truncated/);
  await refused([[{ path: "../escape" }]], {}, /unsafe entry name/);
  await refused([[{ path: "link", type: "link", target: "missing" }]], {}, /not a file in it/);
  await refused([[{ path: "loop", type: "symlink", target: "loop" }, { path: "loop/file" }]], {}, /loop of symbolic links/);
  await refused([file], { maxBytes: 1024 }, /unpacks to more than the 1024 bytes/);
});

test("a small layer cannot make short entries long walks", async t => {
  const refused = (layers, limits, message) => assert.rejects(flatten(t, layers, { limits }), error => error instanceof RootArchiveError && message.test(error.message));
  // Each link leads to the next one through 2,000 needless parts.
  const link = (index, last) => ({ path: `s${index}`, type: "symlink", pax: { linkpath: "./".repeat(2000) + (index === last ? "d" : `s${index + 1}`) } });
  const chain = last => [...Array.from({ length: last + 1 }, (_, index) => link(index, last)), { path: "d", type: "dir" }, { path: "s0/file" }];
  await refused([chain(1)], undefined, /reaches "s0" through symbolic links of more than 4095 bytes/);
  assert.ok((await flatten(t, [chain(0)])).entries.has("d/file"));
  const usual = [{ path: "usr/lib", type: "dir" }, { path: "lib", type: "symlink", target: "usr/lib" }, ...Array.from({ length: 10 }, (_, index) => ({ path: `lib/${index}` }))];
  await refused([usual], { entries: 100, nameBytes: 2 ** 20, linkBytes: 69 }, /through symbolic links of more than 69 bytes/);
  assert.equal((await flatten(t, [usual], { limits: { entries: 100, nameBytes: 2 ** 20, linkBytes: 70 } })).entries.size, 13);
});

test("whiteouts of one directory cost one pass over it, and still hide only lower layers", async t => {
  const { entries } = await flatten(t, [[{ path: "d/old/lower" }], [{ path: "d/.wh..wh..opq" }, { path: "d/old/upper" }, { path: "d/.wh..wh..opq" }]]);
  assert.deepEqual([...entries.keys()].filter(path => path.startsWith("d/old/")), ["d/old/upper"]);

  const count = 20_000, opaque = { path: "d/.wh..wh..opq" };
  const upper = Array.from({ length: count }, (_, index) => ({ path: `d/${index}` }));
  const directory = await mkdtemp(join(tmpdir(), "fabric-layers-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cpu = async entries => {
    const bytes = tar(entries), path = join(directory, "layer");
    await writeFile(path, bytes);
    const before = process.cpuUsage();
    await flattenLayers([{ path, compression: "none", diffId: sha256(bytes) }], { signal: t.signal, maxBytes: 2 ** 30 });
    const { user, system } = process.cpuUsage(before);
    return user + system;
  };
  // As many entries of the other kind take about as long. A pass for each whiteout takes far longer.
  const plain = await cpu([...upper, ...upper]), hiding = await cpu([...upper, ...Array.from({ length: count }, () => opaque)]);
  assert.ok(hiding < 4 * plain, `${hiding / 1000} ms of CPU time against ${plain / 1000} ms`);
});

test("an image that names more than the provider can hold is refused while it is read", async t => {
  const refused = (layers, limits, message) => assert.rejects(flatten(t, layers, { limits }), error => error instanceof RootArchiveError && message.test(error.message));
  const directories = Array.from({ length: 20 }, (_, index) => ({ path: `d${index}`, type: "dir" }));
  const few = { entries: 10, nameBytes: 2 ** 20 };
  await refused([directories], few, /more than 10 files and directories/);
  await refused([directories.slice(0, 6), directories.slice(0, 6)], few, /more than 10/, "what an upper layer replaces counts too");
  await refused([[{ path: "a/b/c/d/e/f/g/h/i/j/k" }]], few, /more than 10/, "directories that no entry names count");
  await refused([Array.from({ length: 20 }, () => ({ path: "./", type: "dir" }))], few, /more than 10/);
  await refused([directories], { entries: 100, nameBytes: 20 }, /names in the image take more than 20 bytes/);
  await refused([[{ path: "a/b/c/d/e/f" }]], { entries: 100, nameBytes: 12 }, /paths in the image take more than 12 bytes/);
  const long = (path, link) => [{ path: "x", ...(link && { type: "symlink" }), pax: link ? { linkpath: path } : { path } }];
  await refused([long("a/".repeat(100_000) + "f")], undefined, /path of more than 4095 bytes/);
  await refused([long("t".repeat(5000), true)], undefined, /path of more than 4095 bytes/);
  await refused([long("n".repeat(256))], undefined, /file name of more than 255 bytes/);
  await refused([long("d/".repeat(1500) + "f")], undefined, /nests more than 1024 directories/);
  assert.equal((await flatten(t, [long("n".repeat(255)), [{ path: `.wh.${"n".repeat(255)}` }, { path: "left" }]])).entries.size, 1);
});
