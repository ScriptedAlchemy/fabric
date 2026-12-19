import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { nativeJobProtocol } from "@fabric/guest/native-job";
import { isNativeSetupInput, readNativeImage } from "../scripts/native-image-check.mjs";
import { stageNativeSetup } from "../scripts/pack.mjs";
import { readCurrentNativeImage } from "./native-image-check.mjs";

const checkout = fileURLToPath(new URL("../", import.meta.url));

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

test("the Debian recipes read apt from the snapshot their base image was built from", async t => {
  // Catches a base image digest bump that leaves apt on an older snapshot, which cannot
  // install development packages for the newer libc6 and libssl3t64 the base already holds.
  const recipes = {
    "native/vm-image/Dockerfile": undefined,
    "native/span/mix-work/Dockerfile": undefined,
  };
  for (const file of Object.keys(recipes)) {
    const recipe = await readFile(file, "utf8");
    const snapshot = /(?:ARG DEBIAN_SNAPSHOT=|snapshot=)(\d{8}T\d{6}Z)/.exec(recipe)?.[1];
    assert.ok(snapshot, `${file} pins no Debian snapshot`);
    const digests = [...recipe.matchAll(/(?:INRELEASE_SHA256=|^\s+)([0-9a-f]{64})\b/gm)].map(match => match[1]);
    assert.equal(digests.length, 3, `${file} does not pin three InRelease digests`);
    const suites = /printf 'deb \[check-valid-until=no\][^\n]*\n\s*(.*) > \/etc\/apt\/sources\.list/.exec(recipe)?.[1];
    assert.ok(suites, `${file} writes no snapshot sources`);
    assert.deepEqual([...suites.matchAll(/(debian(?:-security)?) "\$\{?\w+\}?" (trixie\S*)/g)].map(match => `${match[1]} ${match[2]}`),
      ["debian trixie", "debian trixie-updates", "debian-security trixie-security"], file);
    const check = /base="\$\((.*)\)"/.exec(recipe)?.[1];
    assert.ok(check?.includes("/etc/apt/sources.list.d/debian.sources"), `${file} does not read its base image's snapshot`);
    recipes[file] = { snapshot, digests, check };
  }
  const [vmImage, mixWork] = Object.values(recipes);
  assert.equal(mixWork.snapshot, vmImage.snapshot);
  assert.deepEqual(mixWork.digests, vmImage.digests);

  const scratch = await mkdtemp(join(tmpdir(), "fabric-debian-snapshot-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const sources = join(scratch, "debian.sources");
  for (const { snapshot, check } of Object.values(recipes)) {
    const read = async (debian, security) => {
      await writeFile(sources, `Types: deb\n# http://snapshot.debian.org/archive/debian/${debian}\nURIs: http://deb.debian.org/debian\n\n` +
        `Types: deb\n# http://snapshot.debian.org/archive/debian-security/${security}\nURIs: http://deb.debian.org/debian-security\n`);
      const { stdout } = await execute("sh", ["-c", check.replace("/etc/apt/sources.list.d/debian.sources", sources)]);
      return stdout.trim();
    };
    assert.equal(await read(snapshot, snapshot), snapshot);
    assert.notEqual(await read(snapshot, "20991231T000000Z"), snapshot);
    assert.notEqual(await read("20000101T000000Z", "20000101T000000Z"), snapshot);
  }
});

test("native image provenance rejects changed sources with the same agent protocol", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "fabric-image-sources-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(join(scratch, "agent"));
  await mkdir(join(scratch, "patches"));
  const patch = "patches/9p.patch";
  const files = ["Dockerfile", "agent/main.go", "agent/go.mod", "archive.go", "kernel.config", "kernel.arm64.config", "kernel.arm64-64k.config", patch];
  const sources = {};
  for (const file of files) {
    await writeFile(join(scratch, file), file);
    sources[file] = createHash("sha256").update(file).digest("hex");
  }
  assert.equal(readCurrentNativeImage(scratch, scratch), undefined);
  const manifest = { architecture: "arm64", pageSize: 65536, agentProtocol: 3, sources };
  await writeFile(join(scratch, "manifest.json"), JSON.stringify(manifest));
  assert.deepEqual(readCurrentNativeImage(scratch, scratch), manifest);
  await writeFile(join(scratch, patch), "changed patch");
  assert.throws(() => readCurrentNativeImage(scratch, scratch), /patches\/9p\.patch changed/);
  await rm(join(scratch, patch));
  assert.throws(() => readCurrentNativeImage(scratch, scratch), /patches\/9p\.patch was removed/);
  await writeFile(join(scratch, patch), patch);
  await writeFile(join(scratch, "patches/new.patch"), "new patch");
  assert.throws(() => readCurrentNativeImage(scratch, scratch), /no hash for patches\/new\.patch/);
  await rm(join(scratch, "patches/new.patch"));
  await writeFile(join(scratch, "kernel.arm64-64k.config"), "changed config");
  assert.throws(() => readCurrentNativeImage(scratch, scratch),
    /kernel\.arm64-64k\.config changed\. Run scripts\/build-native-vm-image\.sh arm64-64k/);
  await writeFile(join(scratch, "kernel.arm64-64k.config"), "kernel.arm64-64k.config");
  await writeFile(join(scratch, "Dockerfile"), "changed recipe");
  assert.throws(() => readCurrentNativeImage(scratch, scratch), /Dockerfile changed/);
  await writeFile(join(scratch, "Dockerfile"), "Dockerfile");
  const { Dockerfile: _recipe, ...withoutRecipe } = sources;
  await writeFile(join(scratch, "manifest.json"), JSON.stringify({ ...manifest, sources: withoutRecipe }));
  assert.throws(() => readCurrentNativeImage(scratch, scratch), /no hash for Dockerfile/);
  await writeFile(join(scratch, "manifest.json"), JSON.stringify(manifest));
  await writeFile(join(scratch, "agent/main.go"), "agent/main.go\n");
  assert.throws(() => readCurrentNativeImage(scratch, scratch),
    /agent\/main\.go changed\. Run scripts\/build-native-vm-image\.sh arm64-64k/);
});

test("an image built from the checkout matches its packaged sources", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "fabric-image-packaged-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const recipe = join(checkout, "native/vm-image");
  assert.ok(existsSync(join(recipe, "agent/port_linux_test.go")), "the checkout has agent tests");
  const sources = {};
  for (const file of globSync("**/*", { cwd: recipe })) {
    if (isNativeSetupInput(file) && statSync(join(recipe, file)).isFile()) {
      sources[file] = createHash("sha256").update(readFileSync(join(recipe, file))).digest("hex");
    }
  }
  const image = join(scratch, "image");
  await mkdir(image);
  await writeFile(join(image, "manifest.json"), JSON.stringify({ architecture: "arm64", pageSize: 4096, sources }));
  stageNativeSetup(join(scratch, "stage"));
  assert.ok(readNativeImage(image, recipe, "arm64"));
  assert.ok(readNativeImage(image, join(scratch, "stage/setup/native/vm-image"), "arm64"));
});

test("the image recipe records the agent sources the packer ships", async () => {
  // The Dockerfile's shell pattern must keep the same files as isNativeSetupInput.
  const dockerfile = await readFile(join(checkout, "native/vm-image/Dockerfile"), "utf8");
  const pattern = dockerfile.match(/^\s*(\*\/build\S*)\) continue ;;/m)?.[1];
  assert.ok(pattern, "the Dockerfile filters its recorded agent sources");
  const paths = ["agent/main.go", "agent/go.sum", "agent/port_linux_test.go", "agent/testdata/x", "agent/test",
    "agent/build/out", "agent/tests/a.go", "agent/x.o", "agent/x.a", "agent/x.bin", "agent/x.obj", "agent/x.node",
    "agent/builder.go", "agent/latest.go", "agent/sub/test_helper.go"];
  const { stdout } = await execute("sh", ["-c", `for file in "$@"; do case "/$file" in ${pattern}) ;; *) echo "$file" ;; esac; done`,
    "sh", ...paths]);
  assert.deepEqual(stdout.trim().split("\n"), paths.filter(isNativeSetupInput));
});

test("the built arm64-64k image declares its architecture and guest page size", async t => {
  const directory = fileURLToPath(new URL("../build/native-vm/arm64-64k/", import.meta.url));
  const manifest = readCurrentNativeImage(directory);
  if (!manifest) return t.skip("arm64-64k image has not been built");
  const { agentProtocol, architecture, pageSize } = manifest;
  assert.equal(architecture, "arm64");
  assert.equal(pageSize, 65536);
  assert.equal(agentProtocol, nativeJobProtocol);
  const kernel = await readFile(join(directory, "Image"));
  const start = kernel.indexOf("IKCFG_ST");
  const end = kernel.indexOf("IKCFG_ED", start + 8);
  assert.ok(start >= 0 && end > start, "embedded kernel config");
  assert.match(gunzipSync(kernel.subarray(start + 8, end)).toString(), /^CONFIG_NET_9P_FD=y$/m);
});

test("the initramfs supplies boot devices and a sticky /tmp directory", async t => {
  const arch = process.arch === "x64" ? "x86_64" : process.arch;
  const directory = fileURLToPath(new URL(`../build/native-vm/${arch}/`, import.meta.url));
  if (!readCurrentNativeImage(directory)) return t.skip("native image has not been built");
  const packed = await readFile(join(directory, "initramfs.cpio.gz"));

  const archive = gunzipSync(packed);
  const devices = new Map();
  let tmpMode;
  for (let offset = 0; offset < archive.length;) {
    assert.equal(archive.toString("ascii", offset, offset + 6), "070701");
    const field = index => Number.parseInt(archive.toString("ascii", offset + 6 + index * 8, offset + 14 + index * 8), 16);
    const nameEnd = offset + 110 + field(11);
    const name = archive.toString("utf8", offset + 110, nameEnd - 1);
    if (name === "TRAILER!!!") break;
    if (name === "dev/console" || name === "dev/null") devices.set(name, [field(1), field(9), field(10)]);
    if (name === "tmp") tmpMode = field(1);
    offset = Math.ceil(nameEnd / 4) * 4 + Math.ceil(field(6) / 4) * 4;
  }
  assert.deepEqual(devices.get("dev/console"), [0o20600, 5, 1]);
  assert.deepEqual(devices.get("dev/null"), [0o20666, 1, 3]);
  assert.equal(tmpMode, 0o41777, "the initramfs /tmp entry is a directory with mode 1777");
});
