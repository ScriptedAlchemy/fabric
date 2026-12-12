import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { assembleCompression, compressionScript } from "../scripts/group-compression.mjs";

const exec = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const names = {
  pigz: ["linux-1.tar.gz", "linux-2.tar.gz", "linux-3.tar.gz"],
  gzip: ["linux.tar.gz"],
};
const input = Buffer.from("abcdefɸ\0xyzabcde");
const keys = Object.entries(names).flatMap(([job, files]) => files.map(file => `${job}/${file}`));
const parts = [
  { id: "pigz-0", job: "pigz", index: 0, count: 3 },
  { id: "gzip-0", job: "gzip", index: 0, count: 2 },
  { id: "pigz-1", job: "pigz", index: 1, count: 3 },
  { id: "gzip-1", job: "gzip", index: 1, count: 2 },
  { id: "pigz-2", job: "pigz", index: 2, count: 3 },
];
const ranges = {
  pigz: [input.subarray(0, 6), input.subarray(6, 12), input.subarray(12)],
  gzip: [input.subarray(0, 9), input.subarray(9)],
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "group-compression-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "outputs");
  await mkdir(output);
  return {
    output, destination: join(root, "assembled"), parts,
    expected: new Map([...keys.map(key => [key, hash(input)]), ["browser/proof", hash("proof")]]),
  };
}

async function writeParts(output) {
  for (const { id, job, index } of parts) {
    const directory = join(output, id);
    await mkdir(directory);
    const bytes = gzipSync(ranges[job][index]);
    for (const name of names[job]) await writeFile(join(directory, name), bytes);
  }
}

async function commandExists(name) {
  return exec("/bin/sh", ["-c", 'command -v "$1"', "compression-test", name]).then(() => true, () => false);
}

test("compression scripts create deterministic ordered members and detect shell pipeline failures", async t => {
  const tools = process.platform === "darwin" ? ["gdd", "gstat"] : ["dd", "stat"];
  for (const tool of [...tools, "gzip"]) {
    if (!await commandExists(tool)) return t.skip(`Requires ${tool} to run the guest compression script`);
  }
  const options = await fixture(t);
  const root = dirname(options.output);
  const source = join(root, "linux.tar");
  const scratch = join(root, "scratch");
  await writeFile(source, input);
  await mkdir(scratch);
  const hostTools = process.platform === "darwin" ? 'dd() { gdd "$@"; }\nstat() { gstat "$@"; }' : "";
  const hasPigz = await commandExists("pigz");
  if (!hasPigz) t.diagnostic("Using gzip for the pigz subprocess after checking the pigz arguments");
  const pigz = hasPigz ? "" : `pigz() {
  test "$*" = "-n -p 4 -c"
  gzip -n -c
}`;
  const run = (job, index, count, out, overrides = "") => exec("/bin/sh", ["-ec", `
out="$2"
scratch="$3"
${hostTools}
${pigz}
${overrides}
${compressionScript(job, index, count, 4).replace("compression_input=/opt/span/linux-6.12.120.tar", 'compression_input="$1"')}`,
  "compression-test", source, out, scratch]);

  for (const { id, job, index, count } of parts) {
    const out = join(options.output, id);
    await mkdir(out);
    await run(job, index, count, out);
    assert.deepEqual(await readdir(out), names[job]);
    const first = await Promise.all(names[job].map(name => readFile(join(out, name))));
    for (const bytes of first) assert.deepEqual(gunzipSync(bytes), ranges[job][index]);
    await run(job, index, count, out);
    const second = await Promise.all(names[job].map(name => readFile(join(out, name))));
    assert.deepEqual(second, first);
  }
  const assembled = await assembleCompression(options);
  assert.equal(assembled.length, 4);
  assert.ok(assembled.every(file => file.decodedSha256 === hash(input)));

  const failure = join(root, "failure");
  await mkdir(failure);
  await assert.rejects(run("gzip", 0, 1, failure, 'dd() { printf "read failed\\n" >&2; return 7; }'),
    { code: 1, stderr: "read failed\n" });
  await assert.rejects(run("gzip", 0, 1, failure, 'dd() { printf "x"; printf "1 byte copied\\n" >&2; }'),
    { code: 1, stderr: "Compression range read was short\n" });
  await assert.rejects(run("gzip", 0, 1, failure, "gzip() { cat >/dev/null; return 19; }"), { code: 19 });
});

test("compression scripts reject invalid job, range and thread arguments", () => {
  assert.throws(() => compressionScript("other", 0, 1, 1), /compressor/);
  for (const [index, count] of [[-1, 1], [1, 1], [0, 0], [0, 1.5], [0.5, 1]]) {
    assert.throws(() => compressionScript("gzip", index, count, 1), /range/);
  }
  assert.throws(() => compressionScript("pigz", 0, 1, "4; false"), /thread count/);
});

test("assembly publishes four verified archives in one directory and preserves their ordered members", async t => {
  const options = await fixture(t);
  await writeParts(options.output);
  const results = await assembleCompression(options);
  assert.deepEqual(results.map(({ key }) => key), keys);
  for (const { key, sha256, decodedSha256, bytes } of results) {
    const file = await readFile(join(options.destination, key));
    const [job, name] = key.split("/");
    const members = await Promise.all(parts.filter(part => part.job === job)
      .map(({ id }) => readFile(join(options.output, id, name))));
    assert.deepEqual(file, Buffer.concat(members));
    assert.deepEqual(gunzipSync(file), input);
    assert.deepEqual({ sha256, decodedSha256, bytes }, {
      sha256: hash(file), decodedSha256: hash(input), bytes: file.length,
    });
  }
});

test("assembly rejects incomplete, duplicate and out-of-order part metadata", async t => {
  const options = await fixture(t);
  for (const [badParts, reason] of [
    [parts.slice(0, -1), /Incomplete.*pigz/],
    [parts.filter(part => part.job !== "gzip"), /Incomplete.*gzip/],
    [[parts[2], parts[1], parts[0], ...parts.slice(3)], /coverage or order/],
    [[...parts.slice(0, -1), { ...parts.at(-1), count: 4 }], /coverage or order/],
    [[...parts.slice(0, -1), { ...parts.at(-1), index: 1 }], /coverage or order/],
    [[...parts.slice(0, -1), { ...parts.at(-1), id: "PIGZ-0" }], /Duplicate/],
    [[...parts.slice(0, -1), { ...parts.at(-1), id: "../elsewhere" }], /Invalid compression part/],
  ]) {
    await assert.rejects(assembleCompression({ ...options, parts: badParts }), reason);
  }
  await assert.rejects(assembleCompression({ ...options, expected: new Map() }), /expected compression SHA-256/);
  assert.deepEqual(await readdir(dirname(options.output)), ["outputs"]);
});

test("assembly removes its staging directory on invalid files and decoded content", async t => {
  const options = await fixture(t);
  await writeParts(options.output);
  const part = join(options.output, "gzip-1", "linux.tar.gz");
  const original = await readFile(part);
  const assertFailed = async reason => {
    await assert.rejects(assembleCompression(options), reason);
    assert.deepEqual(await readdir(dirname(options.output)), ["outputs"]);
  };
  await writeFile(part, gzipSync("wrong bytes"));
  await assertFailed(/Decoded SHA-256 mismatch for gzip\/linux.tar.gz/);
  await writeFile(part, original.subarray(0, -1));
  await assertFailed({ code: "Z_BUF_ERROR" });
  await writeFile(part, original);
  await appendFile(part, Buffer.alloc(2));
  await assertFailed(/Unexpected trailing bytes/);
  await writeFile(part, Buffer.alloc(0));
  await assertFailed(/Nonregular or empty compression part/);
  await rm(part);
  await assertFailed({ code: "ENOENT" });
  await symlink(join(options.output, "gzip-0", "linux.tar.gz"), part);
  await assertFailed({ code: "ELOOP" });
  await rm(part);
  await mkdir(part);
  await assertFailed(/Nonregular or empty compression part/);
  const directory = dirname(part);
  await rm(directory, { recursive: true });
  await symlink(join(options.output, "gzip-0"), directory);
  await assertFailed(/Nonregular compression part directory/);
});

test("assembly preserves occupied destinations and publishes to a separate absolute directory once", async t => {
  const options = await fixture(t);
  await writeParts(options.output);
  await mkdir(options.destination);
  await assert.rejects(assembleCompression(options), /already exists/);
  assert.deepEqual(await readdir(options.destination), []);
  await rm(options.destination, { recursive: true });
  await assert.rejects(assembleCompression({ ...options, destination: "assembled" }), /absolute paths/);
  await assert.rejects(assembleCompression({ ...options, destination: join(options.output, "nested") }), /separate/);
  const alias = join(dirname(options.output), "alias");
  await symlink(options.output, alias);
  await assert.rejects(assembleCompression({ ...options, destination: join(alias, "nested") }), /separate/);
  const reason = new Error("cancel assembly");
  await assert.rejects(assembleCompression({ ...options, signal: AbortSignal.abort(reason) }), error => error === reason);
  await assert.rejects(lstat(options.destination), { code: "ENOENT" });

  const outcomes = await Promise.allSettled([assembleCompression(options), assembleCompression(options)]);
  assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), ["fulfilled", "rejected"]);
  assert.match(outcomes.find(outcome => outcome.status === "rejected").reason.message, /already exists/);
  assert.deepEqual(await readdir(dirname(options.output)), ["alias", "assembled", "outputs"]);
});
