import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { listenControl } from "../src/control-socket.ts";
import { checkInputs, parseInputs, stageInputs } from "../src/job-inputs.ts";
import { UsageError } from "../src/usage.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-job-inputs-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const usage = pattern => error => error instanceof UsageError && pattern.test(error.message);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const live = new AbortController().signal;

test("--input names a guest file after the host file unless it is given a name", () => {
  assert.deepEqual(parseInputs(["prompt.txt", "data=results/2026.json", "/abs/dir/model.bin", "table=./a=b.txt", ".env"]), [
    { name: "prompt.txt", path: "prompt.txt" },
    { name: "data", path: "results/2026.json" },
    { name: "model.bin", path: "/abs/dir/model.bin" },
    { name: "table", path: "./a=b.txt" },
    { name: ".env", path: ".env" },
  ]);
  assert.deepEqual(parseInputs([]), []);
});

test("--input refuses a name the guest path cannot hold, a repeated name and too many files", () => {
  // The text before = is a name only without a slash, so this is a file whose own name needs replacing.
  assert.throws(() => parseInputs(["./a=b.txt"]), usage(/cannot name a guest file "a=b\.txt"\. Choose a name .* --input NAME=\.\/a=b\.txt/));
  assert.throws(() => parseInputs(["my notes.txt"]), usage(/cannot name a guest file "my notes\.txt"/));
  assert.throws(() => parseInputs(["..=x"]), usage(/cannot name a guest file "\.\."/));
  assert.throws(() => parseInputs(["=x"]), usage(/cannot name a guest file ""/));
  assert.throws(() => parseInputs(["data="]), usage(/--input needs \[NAME=\]FILE/));
  assert.throws(() => parseInputs([""]), usage(/--input needs \[NAME=\]FILE/));
  assert.throws(() => parseInputs(["a/data.json", "b/data.json"]), usage(/names data\.json twice/));
  assert.throws(() => parseInputs(["README", "readme=other"]), usage(/names readme twice/), "names are compared without case");
  assert.throws(() => parseInputs(Array.from({ length: 257 }, (_, index) => "f" + index)), usage(/at most 256 inputs/));
});

test("a missing input and a directory are refused before anything is staged", async t => {
  const directory = await fixture(t);
  const home = join(directory, "home");
  await assert.rejects(checkInputs(parseInputs([join(directory, "absent")])), usage(/--input found no file at .*absent\./));
  await assert.rejects(checkInputs(parseInputs(["d=" + directory])), usage(/needs a file and .* is not one\. Share a directory/));
  await assert.rejects(stageInputs(home, "job-1", parseInputs([join(directory, "absent")]), live), UsageError);
  await assert.rejects(lstat(home), { code: "ENOENT" });
});

test("inputs are copied into private staging and hashed from the copy", async t => {
  const directory = await fixture(t);
  const home = join(directory, "home");
  const big = Buffer.alloc((3 << 20) + 17, "fabric"), empty = Buffer.alloc(0);
  await writeFile(join(directory, "big.bin"), big, { mode: 0o600 });
  await writeFile(join(directory, "empty"), empty);
  await symlink(join(directory, "big.bin"), join(directory, "link"));
  const staged = await stageInputs(home, "job-1", parseInputs([join(directory, "big.bin"), "none=" + join(directory, "empty"), "linked=" + join(directory, "link")]), live);

  assert.deepEqual(staged.inputs, [
    { name: "big.bin", bytes: big.length, sha256: sha256(big) },
    { name: "none", bytes: 0, sha256: sha256(empty) },
    { name: "linked", bytes: big.length, sha256: sha256(big) },
  ]);
  assert.equal(staged.export.name, "inputs-job-1");
  assert.match(staged.export.publication, /^[0-9a-f-]{36}$/);
  assert.equal(dirname(dirname(staged.directory)), join(home, "staging", "inputs"));
  assert.deepEqual((await readdir(staged.directory)).sort(), ["big.bin", "linked", "none"]);
  // Only this user reaches the copies on the host. Inside the guest any user can read them and none can write.
  assert.equal((await lstat(dirname(staged.directory))).mode & 0o777, 0o700);
  assert.equal((await lstat(staged.directory)).mode & 0o777, 0o555);
  for (const name of ["big.bin", "linked", "none"]) {
    const info = await lstat(join(staged.directory, name));
    assert.ok(info.isFile(), `${name} is staged as a file`);
    assert.equal(info.mode & 0o777, 0o444);
  }

  // The digest describes the staged bytes, which a later change to the original does not reach.
  await writeFile(join(directory, "big.bin"), "replaced");
  assert.deepEqual(await readFile(join(staged.directory, "big.bin")), big);

  assert.equal(await staged.discard(), undefined);
  assert.deepEqual(await readdir(join(home, "staging", "inputs")), []);
});

test("a failed or cancelled staging leaves nothing behind", async t => {
  const directory = await fixture(t);
  const home = join(directory, "home");
  await writeFile(join(directory, "first"), "one");
  await mkdir(join(directory, "sub"));
  await writeFile(join(directory, "sub", "second"), "two");
  const requested = parseInputs([join(directory, "first"), join(directory, "sub", "second")]);
  const cancelled = new AbortController();
  cancelled.abort(new Error("stop"));
  await assert.rejects(stageInputs(home, "job-2", requested, cancelled.signal), /stop/);
  assert.deepEqual(await readdir(join(home, "staging", "inputs")), []);
});

test("discard keeps exported files while their export cannot be confirmed withdrawn", { skip: unixSocketUnavailable }, async t => {
  const directory = await fixture(t);
  const home = join(directory, "home");
  await writeFile(join(directory, "first"), "one");
  const staged = await stageInputs(home, "job-3", parseInputs([join(directory, "first")]), live);
  {
    const requests = [];
    await using listener = await listenControl(createServer((req, res) => {
      requests.push([req.method, req.url]);
      res.writeHead(503).end("{}");
    }), home);
    assert.equal(await staged.discard(true), dirname(staged.directory));
    assert.deepEqual(requests, [["DELETE", "/exports/" + staged.export.name]]);
    assert.deepEqual(await readdir(staged.directory), ["first"]);
  }
  assert.equal(await staged.discard(true), undefined);
  assert.deepEqual(await readdir(join(home, "staging", "inputs")), []);
});
