// BUILD_DISK=<prepared Rspack image> MF_FIXTURE=<mf-runtime-build.tar.gz> node lab/demos/fabric/mixed-repo-work.mjs <kernel> [manifest]
// Generate MF_FIXTURE with lab/demos/fabric/mf-runtime-build.py.
// MIXED_PIN=<static Linux arm64 pin binary> pins the Rust tree to the primary and the Federation tree to the secondary.
// Run one cold Rspack crate build and one browser runtime bundle/source package concurrently.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inBuildRoot } from "./cargo-guest.mjs";

const rspack = "07c8868736de8abeb1706f99b1ad2f2ce4d893e7";
const federation = "b554a6fa98cbf0798edd8c4dbee214866335654a";
const fixtureSha = "820007da481b57feda1d3cd3a3867033e852fb79a6f5b5bbf3b194f4c4da8f1d";
const bundleSha = "c560e90f83625680acaf3bc5198a2c6713b24f33a1af84008ed8a2b844ea329f";
const sourceSha = "4a07d6866c8683aa14933af1fcf73fee44c1299903d826ff37646af8e8d41d15";
// Native Linux/arm64 and Unkernel cold builds reproduced the five libraries in rspack-direct-hold.json.
const libraries = {
  bitflags: "cecd42767d8f55e668e4002a26d1d4523cfff1eab888cde6b7e73913477c4143",
  css_module_lexer: "f2acb9ca257ef0a20d26d62bfb7fc5b414b13c08755b67b2baa32a49e7008174",
  memchr: "630e6bea99c95f71c8e9caf99ea9b8634d1d69b2b5277ac5037e0b175ba28608",
  rustc_hash: "ba07dac34625ecc93e05d2bdea9b680c1a0470fdc8e59dbec008caaa7c389b89",
  smallvec: "bf31791240c13b5392b4789471612d086329a84bb11f487624592a9544ef93c7",
};

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const work = "/tmp/mixed-repo";
const cargo = `cd /work/rspack
export CARGO_TARGET_DIR=${work}/target
cargo build --message-format=json-render-diagnostics --locked --offline -p css-module-lexer >${work}/cargo.json`;
const buildMF = `cd ${work}/mf
sh build.sh
tar --sort=name --format=gnu --mtime=@0 --owner=0 --group=0 --mode=u=rwX,go=rX --numeric-owner -cf source.tar packages`;

const expectedRows = [...Object.entries(libraries), ["runtime.js", bundleSha], ["source.tar", sourceSha]];
const manifest = expectedRows.map(row => row.join(" ")).join("\n");
export function readMixedReceipt(text, digest) {
  const [rows, clock] = text.split("\nCLOCK\n");
  assert.equal(rows, manifest, "built libraries, browser bundle, or round-tripped sources differ from the pinned outputs");
  assert.equal(digest, sha(rows + "\n"), "timed output differs from the verified artifact manifest");
  const times = clock?.split(/\s+/).map(Number);
  assert.ok(times?.length === 4 && times.every(Number.isFinite), "missing job clocks");
  const [rustStart, rustEnd, mfStart, mfEnd] = times;
  assert.ok(rustEnd >= rustStart && mfEnd >= mfStart, "job clock moved backwards");
  const overlap = Math.min(rustEnd, mfEnd) - Math.max(rustStart, mfStart);
  assert.ok(overlap > 0, "jobs did not overlap within /proc/uptime resolution");
  const seconds = n => Math.round(n * 100) / 100;
  return { rspack: { revision: rspack, package: "css-module-lexer", seconds: seconds(rustEnd - rustStart), libraries },
    moduleFederation: { revision: federation, seconds: seconds(mfEnd - mfStart), bundleSha256: bundleSha,
      sourceTarSha256: sourceSha, bundleBytes: 75385, sourceTarBytes: 368640, fixtureSha256: fixtureSha },
    overlapSeconds: seconds(overlap) };
}

export function verifyCargoEvents(events, hashes) {
  const files = new Map(hashes.split("\n").map(row => {
    const [, digest, path] = /^([a-f0-9]{64})  (target\/[^\s]+)$/.exec(row) ?? [];
    assert.ok(path, "invalid library checksum record");
    return [work + "/" + path, digest];
  }));
  const cold = new Set();
  for (const line of events.split("\n")) {
    const event = JSON.parse(line);
    if (event.reason !== "compiler-artifact") continue;
    const name = event.target.name;
    assert.ok(Object.hasOwn(libraries, name) && !cold.has(name), "unexpected or duplicate library " + name);
    assert.equal(event.fresh, false, "expected a cold compilation of " + name);
    assert.ok(event.target.kind.some(kind => kind === "rlib" || kind === "lib"));
    if (name === "css_module_lexer") assert.match(event.package_id, /^path\+file:\/\/\/work\/rspack\/crates\/css-module-lexer#[^/]+$/);
    else assert.ok(event.package_id.startsWith("registry+") && event.package_id.split("#")[1]?.startsWith(name.replaceAll("_", "-") + "@"), "wrong registry crate for " + name);
    const libs = event.filenames.filter(path => path.endsWith(".rlib"));
    assert.equal(libs.length, 1);
    assert.equal(files.get(libs[0]), libraries[name], "Cargo library differs from the reference for " + name);
    cold.add(name);
  }
  assert.equal(cold.size, Object.keys(libraries).length, "missing cold Cargo artifact");
}

const stamp = 'stamp() { read -r t rest </proc/uptime; echo "$t"; }';
function timedJob({ run }, job) {
  if (job === "rust") return `stamp >rust.start
${run(cargo)}
find target -name '*.rlib' -type f -exec sha256sum '{}' \\; >rlibs
awk '{name=$2; sub(/^.*\\/lib/,"",name); sub(/(-[a-f0-9]+)?[.]rlib$/,"",name); print name,$1}' rlibs >hashes
LC_ALL=C sort -u hashes >cargo.hash
stamp >rust.end`;
  return `stamp >mf.start
${run(buildMF)}
cd mf
gzip -6 -c <source.tar >source.tar.gz
gzip -dc source.tar.gz >roundtrip.tar
cmp source.tar roundtrip.tar
test "$(wc -c <runtime.js)" -eq 75385 && test "$(wc -c <roundtrip.tar)" -eq 368640 || exit 1
bundle=$(sha256sum runtime.js)
source=$(sha256sum roundtrip.tar)
printf 'runtime.js %s\\nsource.tar %s\\n' "\${bundle%% *}" "\${source%% *}" >../mf.hash
stamp >../mf.end`;
}

async function workspace(sh, nativeRoot) {
  const root = nativeRoot ?? "/buildroot";
  assert.ok(root.startsWith("/"), "expected a dedicated build root");
  const run = script => root === "/" ? `sh -ec ${quote(script)}` : inBuildRoot(script).replace("chroot /buildroot ", () => `chroot ${quote(root)} `);
  const dir = quote(resolve(root, "." + work));
  if (!nativeRoot) {
    await sh(`mkdir -p /buildroot
mount -t ext4 -o ro,noload /dev/wda /buildroot
for fs in proc dev sys; do mount -o bind /$fs /buildroot/$fs; done
mount -t tmpfs tmpfs /buildroot/tmp`);
  }
  await sh(`test "$(stat -f -c %T ${quote(resolve(root, "tmp"))})" = tmpfs && mkdir -m 700 ${dir}`);
  return { dir, run, cleanup: () => sh(`rm -rf ${dir}`) };
}

async function prepareJob(sh, { dir, run }, job, fixturePath) {
  if (job === "rust") {
    await sh(run(`cd /work/rspack
git_cmd() { git --no-optional-locks -c safe.directory=/work/rspack "$@"; }
test "$(git_cmd rev-parse HEAD)" = ${rspack} && git_cmd diff --quiet HEAD -- || { echo "Unexpected Rspack checkout" >&2; exit 1; }
test "$(rustc -V)" = 'rustc 1.102.0-nightly (8eb778d04 2026-11-12)'`));
    return;
  }
  if (!fixturePath) throw new Error("Set MF_FIXTURE to the pinned Module Federation runtime fixture");
  const bytes = await readFile(fixturePath);
  assert.equal(sha(bytes), fixtureSha, "wrong Module Federation fixture");
  await sh(`cd ${dir}; cat >fixture.tar.gz && echo "${fixtureSha}  fixture.tar.gz" | sha256sum -c - && gzip -dc fixture.tar.gz >fixture.tar`, bytes);
  await sh(run(`cd ${work}; mkdir mf; tar -xf fixture.tar -C mf`));
}

async function checkRust(sh, dir) {
  const proof = await sh(`cd ${dir}; cat cargo.json; echo CHECKSUMS; cat rlibs`);
  verifyCargoEvents(...proof.split("\nCHECKSUMS\n"));
}

/** Prepare one guest per job. The caller owns the VM, the timing barrier and cleanup. */
export async function prepareMixedRepoJob(sh, job, { nativeRoot, fixturePath } = {}) {
  assert.ok(job === "mf" || job === "rust", "expected mf or rust");
  assert.ok(job === "mf" || nativeRoot !== "/", "Rust needs a dedicated prepared root");
  const ctx = await workspace(sh, nativeRoot);
  try {
    await prepareJob(sh, ctx, job, fixturePath);
    const file = job === "rust" ? "cargo.hash" : "mf.hash";
    const rows = job === "rust" ? Object.entries(libraries) : expectedRows.slice(-2);
    return { cleanup: ctx.cleanup,
      command: `set -eu\ncd ${ctx.dir}\n${stamp}\n(${timedJob(ctx, job)})\nsha256sum ${file} | cut -d' ' -f1`,
      async verify(digest) {
        const manifest = await sh(`cd ${ctx.dir}; cat ${file}`);
        assert.equal(manifest, rows.map(row => row.join(" ")).join("\n"));
        assert.equal(digest, sha(manifest + "\n"));
        if (job === "rust") await checkRust(sh, ctx.dir);
        const clock = await sh(`cd ${ctx.dir}; cat ${job}.start ${job}.end`);
        const [first, last] = clock.split(/\s+/).map(Number);
        assert.ok(Number.isFinite(first) && Number.isFinite(last) && last >= first);
        return { job, seconds: Math.round((last - first) * 100) / 100, artifacts: Object.fromEntries(rows), digest };
      } };
  } catch (error) {
    await ctx.cleanup();
    throw error;
  }
}

/** nativeRoot is a read-only prepared root with /proc, /dev, /sys and private writable tmpfs /tmp already mounted. */
export async function runMixedRepoWork({ sh, measure, masks }, { fixturePath, nativeRoot, pinPath } = {}) {
  assert.notEqual(nativeRoot, "/", "Rust needs a dedicated prepared root");
  const ctx = await workspace(sh, nativeRoot);
  try {
    await prepareJob(sh, ctx, "rust");
    await prepareJob(sh, ctx, "mf", fixturePath);
    let manualPlacement;
    if (pinPath) {
      assert.ok(masks && [masks.primary, masks.secondary].every(mask => /^[0-9a-f]{1,16}$/.test(mask) && BigInt("0x" + mask) > 0n),
        "manual placement requires two guest CPU masks supported by pin.c (up to 64 CPUs)");
      assert.equal(BigInt("0x" + masks.primary) & BigInt("0x" + masks.secondary), 0n, "member masks overlap");
      await sh(`cd ${ctx.dir}; cat >pin && chmod 700 pin`, await readFile(pinPath));
      manualPlacement = { rust: masks.primary, mf: masks.secondary };
    }
    const jobCommand = job => {
      const command = timedJob(ctx, job);
      if (!manualPlacement) return `(${command})`;
      const readMask = `awk '/^Cpus_allowed:/ {print $2}' /proc/self/status >${job}.mask`;
      return `./pin ${manualPlacement[job]} sh -ec ${quote(stamp + "\n" + readMask + "\n" + command)}`;
    };
    const result = await measure("mixed-repo-build", `set -eu
cd ${ctx.dir}
${stamp}
${jobCommand("rust")} >rust.log 2>&1 & rust=$!
${jobCommand("mf")} >mf.log 2>&1 & mf=$!
status=0; wait "$rust" || status=1; wait "$mf" || status=1
if [ "$status" -ne 0 ]; then cat rust.log mf.log >&2; exit 1; fi
cat cargo.hash mf.hash >artifacts
sha256sum artifacts | cut -d' ' -f1`, { work: "rspack-css-and-mf-runtime" });
    const receipt = await sh(`cd ${ctx.dir}; cat artifacts; echo CLOCK; cat rust.start rust.end mf.start mf.end`);
    const checked = readMixedReceipt(receipt, result.digest);
    await checkRust(sh, ctx.dir);
    if (manualPlacement) {
      const observed = (await sh(`cd ${ctx.dir}; cat rust.mask mf.mask`)).split("\n");
      assert.deepEqual(observed.map(mask => BigInt("0x" + mask.replaceAll(",", ""))), Object.values(manualPlacement).map(mask => BigInt("0x" + mask)),
        "Linux did not apply both requested whole-job CPU masks");
    }
    return { ...result, ...checked, ...(manualPlacement && { manualPlacement }) };
  } finally {
    await ctx.cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { withPair } = await import("./local-pair.mjs");
  const [kernelPath, manifest] = process.argv.slice(2);
  const disk = process.env.BUILD_DISK;
  if (!disk && !process.env.FABRIC_PAIR_LEAF) throw new Error("Set BUILD_DISK to a prepared Rspack image");
  console.log(JSON.stringify(await withPair({ self: import.meta.url, kernelPath, manifest, disk: { path: disk, readOnly: true } },
    async ctx => ({ ...ctx.report(), ...await runMixedRepoWork(ctx, { fixturePath: process.env.MF_FIXTURE, pinPath: process.env.MIXED_PIN }) })), null, 2));
}
