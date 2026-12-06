import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import test from "node:test";

const execute = promisify(execFile);

test("the native image recipe rejects an unknown architecture before starting Docker", async () => {
  // Catches a recipe that silently builds arm64 while labelling the output as another architecture.
  await assert.rejects(execute("scripts/build-native-vm-image.sh", ["mips64"]), error => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /arm64 and x86_64/);
    assert.doesNotMatch(error.stderr, /docker/i);
    return true;
  });
});

test("the initramfs supplies PID 1's console and fallback device before devtmpfs", async t => {
  const arch = process.arch === "x64" ? "x86_64" : process.arch;
  const packed = await readFile(new URL(`../build/native-vm/${arch}/initramfs.cpio.gz`, import.meta.url)).catch(error => {
    if (error.code !== "ENOENT") throw error;
    t.skip("native image has not been built");
  });
  if (!packed) return;

  const archive = gunzipSync(packed);
  const devices = new Map();
  for (let offset = 0; offset < archive.length;) {
    assert.equal(archive.toString("ascii", offset, offset + 6), "070701");
    const field = index => Number.parseInt(archive.toString("ascii", offset + 6 + index * 8, offset + 14 + index * 8), 16);
    const nameEnd = offset + 110 + field(11);
    const name = archive.toString("utf8", offset + 110, nameEnd - 1);
    if (name === "TRAILER!!!") break;
    if (name === "dev/console" || name === "dev/null") devices.set(name, [field(1), field(9), field(10)]);
    offset = Math.ceil(nameEnd / 4) * 4 + Math.ceil(field(6) / 4) * 4;
  }
  assert.deepEqual(devices.get("dev/console"), [0o20600, 5, 1]);
  assert.deepEqual(devices.get("dev/null"), [0o20666, 1, 3]);
});
