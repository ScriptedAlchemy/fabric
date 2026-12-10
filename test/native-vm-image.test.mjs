import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import test from "node:test";

const execute = promisify(execFile);

test("the native image recipe rejects an unknown architecture before starting Docker", async () => {
  // Catches a recipe that silently builds arm64 while labelling the output as another architecture.
  await assert.rejects(execute("scripts/build-native-vm-image.sh", ["mips64"]), error => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /arm64\|arm64-64k\|x86_64/);
    assert.doesNotMatch(error.stderr, /docker/i);
    return true;
  });
});

test("the arm64-64k recipe exports a separate ARM64 build", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "fabric-image-recipe-"));
  const output = join(scratch, "image");
  try {
    await writeFile(join(scratch, "docker"), `#!/bin/bash
set -eu
test "$1 $2 $3" = "build --platform linux/arm64"
test "$4 $5" = "--build-arg NATIVE_VM_VARIANT=arm64-64k"
test "$8" = "--output"
destination="$(cut -d= -f3- <<< "$9")"
printf '{\\n  "kernel": "Image",\\n  "architecture": "arm64"\\n}\\n' > "$destination/manifest.json"
touch "$destination/Image" "$destination/initramfs.cpio.gz"
`, { mode: 0o700 });
    await execute("scripts/build-native-vm-image.sh", ["arm64-64k"], {
      env: { ...process.env, PATH: `${scratch}:${process.env.PATH}`, NATIVE_VM_IMAGE_DIR: output },
    });
    assert.equal(JSON.parse(await readFile(join(output, "manifest.json"), "utf8")).architecture, "arm64");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("the built arm64-64k image declares its architecture and guest page size", async t => {
  const manifest = await readFile(new URL("../build/native-vm/arm64-64k/manifest.json", import.meta.url), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    t.skip("arm64-64k image has not been built");
  });
  if (manifest === undefined) return;
  const { agentProtocol, architecture, pageSize } = JSON.parse(manifest);
  assert.equal(architecture, "arm64");
  assert.equal(pageSize, 65536);
  assert.equal(agentProtocol, 3);
  const kernel = await readFile(new URL("../build/native-vm/arm64-64k/Image", import.meta.url));
  const start = kernel.indexOf("IKCFG_ST");
  const end = kernel.indexOf("IKCFG_ED", start + 8);
  assert.ok(start >= 0 && end > start, "embedded kernel config");
  assert.match(gunzipSync(kernel.subarray(start + 8, end)).toString(), /^CONFIG_NET_9P_FD=y$/m);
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
