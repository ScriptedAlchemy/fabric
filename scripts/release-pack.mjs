// Build Fabric, pack the published packages, prove the tarballs install and run,
// and print the command that would publish them. This script never publishes.
//
//   node scripts/release-pack.mjs [out directory, default release/]
//
// Checks, each in a fresh empty directory with only the tarballs:
//   host:  npm install, fabric doctor, fabric run --preset portable -- uname -sm,
//          fabric bench portable --rounds 1, and fabric open --no-browser
//   linux: the same in a clean node:24-bookworm container, when Docker is running
// npm install fetches the third-party dependencies from the registry.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { packPackages, root } from "./pack.mjs";

const out = resolve(process.argv[2] ?? join(root, "release"));
const image = "node:24-bookworm";

// One script for the host and the container: install, doctor, run, and check the output.
const check = `set -eu
node --version
npm install --no-audit --no-fund --loglevel=error "$@"
if npx fabric doctor > doctor.out 2>&1; then status=0; else status=$?; fi
cat doctor.out
[ "$status" = 0 ] || { echo "check: fabric doctor exited $status" >&2; exit 1; }
grep -q '^wasm (emulated) ready' doctor.out || { echo "check: doctor reports no Wasm kernel" >&2; exit 1; }
if npx fabric run --preset portable -- uname -sm > run.out 2> run.err; then status=0; else status=$?; fi
cat run.out; cat run.err >&2
[ "$status" = 0 ] || { echo "check: fabric run exited $status" >&2; exit 1; }
grep -Eqx 'Linux [A-Za-z0-9_]+' run.out || { echo "check: uname -sm printed no Linux machine" >&2; exit 1; }
grep -q '^fabric: receipt {' run.err || { echo "check: fabric run printed no receipt" >&2; exit 1; }
if npx fabric bench portable --rounds 1 > bench.out 2>&1; then status=0; else status=$?; fi
tail -n 3 bench.out
[ "$status" = 0 ] || { cat bench.out >&2; echo "check: fabric bench portable exited $status" >&2; exit 1; }
ls portable-*.json > /dev/null || { echo "check: fabric bench portable wrote no record here" >&2; exit 1; }
./node_modules/.bin/fabric open --no-browser > open.out 2>&1 &
open=$!
for _ in $(seq 100); do [ -s open.out ] && break; sleep 0.1; done
node -e '
  const page = new URL(require("fs").readFileSync("open.out", "utf8").split(String.fromCharCode(10))[0]);
  Promise.all(["/", "/web/mf-manifest.json", "/web/unkernel.wasm"].map(path => fetch(new URL(path, page)))).then(async ([html, manifest, kernel]) => {
    if (!(await html.text()).includes("Fabric browser guest") || !manifest.ok || !kernel.ok) throw new Error("fabric open served an incomplete page");
    console.log("fabric open served " + page.origin + " with a " + (await kernel.arrayBuffer()).byteLength + "-byte kernel");
  })' || { kill "$open"; cat open.out >&2; echo "check: fabric open did not serve the browser guest" >&2; exit 1; }
kill "$open"
echo "check: passed"
`;

function step(title) {
  console.log(`\n== ${title}`);
}

step("build");
execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });

step(`pack into ${out}`);
for (const file of !existsSync(out) ? [] : readdirSync(out, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith(".tgz"))) {
  rmSync(join(out, file.name));
}
const tarballs = packPackages(out);
const kib = bytes => `${(bytes / 1024).toFixed(1)} KiB`;
for (const { name, path, size, unpackedSize, files } of tarballs) {
  console.log(`\n${name}  ${path}\n  packed ${kib(size)}, unpacked ${kib(unpackedSize)}, ${files.length} files`);
  for (const file of files) console.log(`  ${String(file.size).padStart(10)}  ${file.path}`);
}

const failures = [];
function run(label, command, args, options) {
  step(label);
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) failures.push(label);
}

// The installed CLI must not borrow this checkout's build.
const { UNKERNEL_BUILD_DIR: _build, FABRIC_NATIVE_IMAGE_DIR: _image, ...env } = process.env;
const host = mkdtempSync(join(tmpdir(), "fabric-release-host-"));
try {
  run(`install and run on this ${process.platform}-${process.arch} host in ${host}`, "sh", ["-c", check, "check", ...tarballs.map(tarball => tarball.path)],
    { cwd: host, env: { ...env, FABRIC_HOME: join(host, "home") } });
} finally {
  rmSync(host, { recursive: true, force: true });
}

if (spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0) {
  run(`install and run in a clean ${image} container`, "docker", ["run", "--rm", "-v", `${out}:/tarballs:ro`, "-w", "/work", image,
    "sh", "-c", check, "check", ...tarballs.map(({ path }) => `/tarballs/${basename(path)}`)]);
} else {
  step("Linux container check skipped: Docker is not running or not installed");
}

step("publish");
console.log("Not run. This is the command that would publish, in dependency order:\n");
console.log(tarballs.map(({ path }) => `npm publish --access public ${path}`).join(" && \\\n  "));

if (failures.length) {
  console.error(`\nFailed: ${failures.join("; ")}`);
  process.exitCode = 1;
}
