import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { nativeJobProtocol } from "@fabric/guest/native-job";
import { isNativeSetupInput, readNativeImage } from "../scripts/native-image-check.mjs";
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

test("the image script compiles a kernel only without a kernel part that fits, and keeps the one it built", async t => {
  // Catches an agent change that compiles the kernel again, and a refused part that fails every later build.
  const scratch = await mkdtemp(join(tmpdir(), "fabric-image-recipe-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const output = join(scratch, "image"), part = join(scratch, "part"), log = join(scratch, "log");
  await writeFile(join(scratch, "docker"), `#!/bin/bash
set -eu
[ "$1" != version ] || exit 0
[[ "$*" == "build --platform linux/arm64 --build-arg NATIVE_VM_VARIANT=arm64-64k "* ]]
target="$(sed -E 's/.* --target ([^ ]+) .*/\\1/' <<< "$*")"
destination="$(sed -E 's/.*,dest=([^ ]+) .*/\\1/' <<< "$*")"
echo "$target" >> "${log}"
if [ "$target" = kernel-part ]; then
  echo current > "$destination/kernel.json"
  exit
fi
[[ "$*" == *"--build-context kernel=$NATIVE_VM_KERNEL_DIR "* ]]
modules="$(sed -E 's/.*--build-context modules=([^ ]+) .*/\\1/' <<< "$*")"
[ -d "$modules" ] && [[ -z "\${NATIVE_VM_GO_MODULES:-}" || "$modules" = "$NATIVE_VM_GO_MODULES" ]]
if [ "$target" = kernel-check ]; then
  grep -q current "$NATIVE_VM_KERNEL_DIR/kernel.json" && : > "$destination/refused" || echo "refused: a renamed patch" > "$destination/refused"
  exit
fi
printf '{\\n  "kernel": "Image",\\n  "architecture": "arm64"\\n}\\n' > "$destination/manifest.json"
touch "$destination/Image" "$destination/initramfs.cpio.gz"
`, { mode: 0o700 });
  const build = async (extra = {}) => {
    await writeFile(log, "");
    const { stderr } = await execute("scripts/build-native-vm-image.sh", ["arm64-64k"], {
      env: { ...process.env, PATH: `${scratch}:${process.env.PATH}`, NATIVE_VM_IMAGE_DIR: output, NATIVE_VM_KERNEL_DIR: part, ...extra },
    });
    return { stderr, targets: (await readFile(log, "utf8")).trim().split("\n") };
  };
  assert.deepEqual((await build()).targets, ["kernel-part", "image"]);
  assert.deepEqual((await build()).targets, ["kernel-check", "image"]);
  await writeFile(join(part, "kernel.json"), "stale");
  const rebuilt = await build();
  assert.deepEqual(rebuilt.targets, ["kernel-check", "kernel-part", "image"]);
  assert.match(rebuilt.stderr, /refused: a renamed patch/);
  assert.deepEqual((await build({ NATIVE_VM_GO_MODULES: scratch })).targets, ["kernel-check", "image"]);
  assert.equal(JSON.parse(await readFile(join(output, "manifest.json"), "utf8")).architecture, "arm64");
});

test("a host without Docker builds the same recipe with buildah and leaves no storage behind", async t => {
  // Catches an image build that needs a Docker daemon, which a CI job on Fabric does not have.
  const scratch = await mkdtemp(join(tmpdir(), "fabric-image-buildah-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const log = join(scratch, "log"), storage = join(scratch, "tmp");
  await mkdir(storage);
  await writeFile(join(scratch, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await writeFile(join(scratch, "crun"), "", { mode: 0o700 });
  await writeFile(join(scratch, "buildah"), `#!/bin/bash
set -eu
root="$2"
while [[ "$1" == --* ]]; do shift 2; done
if [ "$1" = unshare ]; then shift; exec "$@"; fi
mkdir -p "$root/layer"
printf '%s\n' "$@" > "${log}"
exit "\${BUILD_STATUS:-0}"
`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${scratch}:${process.env.PATH}`, TMPDIR: storage };
  const recipe = ["--file", "a recipe", "--target", "kernel-part", "."];
  await execute("native/vm-image/container-build.sh", recipe, { env });
  const args = (await readFile(log, "utf8")).trim().split("\n");
  assert.equal(args[0], "build");
  assert.deepEqual(args.slice(-recipe.length), recipe);
  assert.ok(args.join(" ").includes("--format docker"), "OCI images ignore the recipe's SHELL");
  assert.deepEqual(await readdir(storage), []);
  await assert.rejects(execute("native/vm-image/container-build.sh", recipe, { env: { ...env, BUILD_STATUS: "7" } }), { code: 7 });
  assert.deepEqual(await readdir(storage), []);
  const bare = join(scratch, "bare");
  await mkdir(bare);
  await symlink("/bin/bash", join(bare, "bash"));
  await assert.rejects(execute("/bin/bash", ["native/vm-image/container-build.sh", ...recipe], { env: { ...env, PATH: bare } }),
    { code: 1, stderr: /needs Docker, or buildah.*This machine has no buildah.*outdated runner image/s });
});

test("the Debian recipes read apt from the snapshot their base image was built from", async t => {
  // Catches a base image digest bump that leaves apt on an older snapshot, which cannot
  // install development packages for the newer libc6 and libssl3t64 the base already holds.
  const recipes = {
    "native/vm-image/kernel.Dockerfile": undefined,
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
  const files = ["Dockerfile", "kernel.Dockerfile", "build-kernel.sh", "container-build.sh", "agent/main.go", "agent/go.mod", "archive.go", "manifest.go", "kernel.config", "kernel.arm64.config", "kernel.arm64-64k.config", patch];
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
  assert.ok(readNativeImage(image, recipe, "arm64"));
});

test("an image joins only a kernel part that its own sources produced", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "fabric-image-parts-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const tool = join(scratch, "manifest"), sources = join(scratch, "sources"), part = join(scratch, "part"), out = join(scratch, "out");
  const go = spawnSync(process.env.GO ?? "go", ["build", "-o", tool, "manifest.go"], {
    cwd: join(checkout, "native/vm-image"), encoding: "utf8", env: { ...process.env, GOWORK: "off", GOFLAGS: "" },
  });
  if (go.error?.code === "ENOENT") return t.skip("needs Go for the guest agent");
  assert.equal(go.status, 0, go.stderr);
  const hash = data => createHash("sha256").update(data).digest("hex");
  await cp(join(checkout, "native/vm-image"), sources, { recursive: true });
  // The packer leaves some of these out, so the manifest must not record them.
  for (const file of ["testdata/x", "test/x.go", "build/out", "tests/a.go", "x.o", "x.a", "x.bin", "x.obj", "x.node", "builder.go", "latest.go", "sub/test_helper.go"]) {
    await mkdir(dirname(join(sources, "agent", file)), { recursive: true });
    await writeFile(join(sources, "agent", file), file);
  }
  await mkdir(part);
  await mkdir(out);
  await writeFile(join(out, "initramfs.cpio.gz"), "initramfs");
  const recorded = { "kernel.final.config": hash("final") };
  for (const file of ["kernel.Dockerfile", "build-kernel.sh", "container-build.sh", "kernel.config", "kernel.arm64.config", "kernel.arm64-64k.config", ...globSync("patches/*.patch", { cwd: sources })]) {
    recorded[file] = hash(readFileSync(join(sources, file)));
  }
  const save = async (change = {}) => {
    const files = {};
    for (const name of ["Image", "busybox"]) {
      await writeFile(join(part, name), name);
      files[name] = { sha256: hash(name), bytes: name.length };
    }
    await writeFile(join(part, "kernel.json"), JSON.stringify({ variant: "arm64-64k", architecture: "arm64", pageSize: 65536,
      kernel: "Image", files, inputs: [{ kind: "source", name: "linux" }], packages: { gcc: "1" }, sources: recorded, ...change }));
  };
  const assemble = (variant = "arm64-64k") => execute(tool, [sources, part, variant, out, "golang@sha256:1"]);
  await save();
  await assemble();
  const manifest = readNativeImage(out, sources, "arm64-64k");
  assert.equal(manifest.format, 1);
  assert.equal(manifest.agentProtocol, nativeJobProtocol);
  assert.deepEqual(manifest.files, { Image: { sha256: hash("Image"), bytes: 5 }, "initramfs.cpio.gz": { sha256: hash("initramfs"), bytes: 9 } });
  assert.deepEqual(manifest.inputs, [{ kind: "container", name: "golang", reference: "golang@sha256:1" }, { kind: "source", name: "linux" }]);
  assert.deepEqual(Object.keys(manifest.sources).filter(file => file.startsWith("agent/")).sort(),
    globSync("agent/**/*", { cwd: sources }).filter(file => isNativeSetupInput(file) && statSync(join(sources, file)).isFile()).sort());

  const check = (variant = "arm64-64k") => execute(tool, [sources, part, variant]);
  await check();
  const refused = async (reason, variant) => {
    for (const run of [assemble, check]) {
      await assert.rejects(run(variant), error => {
        assert.match(error.stderr, /^the kernel part does not belong to this image: /);
        assert.match(error.stderr, reason);
        return true;
      });
    }
  };
  await refused(/it is for "arm64-64k", not "arm64"/, "arm64");
  await writeFile(join(part, "Image"), "other");
  await refused(/Image does not match kernel\.json/);
  await save({ sources: { ...recorded, "kernel.config": hash("old") } });
  await refused(/built from another kernel\.config/);
  // The script holds every argument of the kernel build.
  await save({ sources: { ...recorded, "build-kernel.sh": hash("--build-arg KERNEL_VERSION=1") } });
  await refused(/built from another build-kernel\.sh/);
  await save({ sources: { ...recorded, "patches/old.patch": hash("old") } });
  await refused(/built with patches\/old\.patch, which these sources lack/);
  await save();
  await writeFile(join(sources, "patches/new.patch"), "new");
  await refused(/built from another patches\/new\.patch/);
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
