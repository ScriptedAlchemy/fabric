import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pipeline } from "node:stream";
import { parseArgs, promisify } from "node:util";
import { federationStatus } from "./federation-inputs.mjs";
import { packPackages } from "./pack.mjs";
import { nativePackageName, publishedNames } from "./package-scope.mjs";

const { values } = parseArgs({ options: { serve: { type: "boolean" } } });
if (await federationStatus() !== "current") throw new Error("Run npm run build first.");
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "fabric-preview-"));
const files = new Map();
const fetched = new Set();
const stop = new AbortController();
const server = createServer((req, res) => {
  const pkg = files.get(req.url);
  if (!pkg || req.method !== "GET") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": pkg.size });
  pipeline(createReadStream(pkg.path), res, error => {
    if (!error) fetched.add(pkg.name);
  });
});
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const sha = randomBytes(20).toString("hex");
  const repository = "local/fabric";
  const path = name => `/${repository}/${name}@${sha}`;
  const platformPackageContents = {
    "darwin-arm64": ["native/darwin-arm64/unkernel-vz", "native/manifest.json", "native-vm/arm64/Image", "native-vm/arm64/initramfs.cpio.gz"],
    "darwin-x64": [],
    "linux-arm64": ["native/linux-arm64/fabric-rdma", "native/linux-arm64/fabric-peer-link.node", "native/manifest.json",
      "native-vm/arm64/Image", "native-vm/arm64-64k/Image", "native-vm/arm64-64k/manifest.json"],
    "linux-x64": ["native-vm/x86_64/bzImage", "native-vm/x86_64/initramfs.cpio.gz", "native-vm/x86_64/manifest.json"],
  };
  const nativeAssets = process.env.FABRIC_NATIVE_ASSETS;
  for (const pkg of packPackages(join(scratch, "packages"), { preview: { origin, repository, sha }, nativeAssets })) {
    const paths = new Set(pkg.files.map(file => file.path));
    for (const [key, artifacts] of Object.entries(platformPackageContents)) {
      if (pkg.name !== nativePackageName(key)) continue;
      const expected = [`bazel/${key}`, "bazel/manifest.json", ...(nativeAssets ? ["NOTICES.txt", ...artifacts] : [])];
      if (nativeAssets) {
        const licenses = ["LICENSE-GPL-2.0.txt", "source/vm-image/LGPL-2.1.txt"];
        if (artifacts.some(file => file.startsWith("native-vm/"))) expected.push("source/vm-image/Dockerfile", ...licenses);
        const { stdout: notices } = await promisify(execFile)("tar", ["-xOzf", pkg.path, "package/NOTICES.txt"]);
        for (const file of licenses) assert.equal(notices.includes(file), paths.has(file), `${pkg.name} notice for ${file}`);
      }
      for (const file of expected) assert.ok(paths.has(file), `Missing preview artifact ${file} in ${pkg.name}`);
    }
    if (pkg.name === "@fabric/cli") {
      assert.ok(![...paths].some(file => /^(?:setup|remote\/bazel|remote\/node\/native)\//.test(file)), "the CLI ships no host binary or build recipe");
    }
    files.set(path(pkg.name), pkg);
  }
  const url = origin + path("@fabric/cli");
  const command = ["exec", "--yes", "--package=" + url, "--", "fabric"];
  const env = { ...process.env, FABRIC_HOME: join(scratch, "home"), npm_config_cache: join(scratch, "cache") };
  for (const key of ["UNKERNEL_BUILD_DIR", "UNKERNEL_KERNEL_FILE", "FABRIC_NATIVE_IMAGE_DIR", "NODE_PATH"]) delete env[key];
  env.PATH = env.PATH.split(delimiter).filter(dir => !dir.endsWith("/node_modules/.bin")).join(delimiter);
  const fabric = (...args) => promisify(execFile)("npm", ["--prefix", scratch, ...command, ...args], {
    cwd: scratch, env, signal: stop.signal,
  });
  const doctor = await fabric("doctor");
  assert.ok(doctor.stdout.includes(`Fabric 0.0.0-preview.${sha} from the installed package at `), doctor.stdout);
  // npm reads each platform package's os and cpu from its tarball, so it fetches all four and installs one.
  assert.deepEqual([...fetched].sort(), [...publishedNames].sort());
  const host = nativePackageName(`${process.platform}-${process.arch}`);
  if (publishedNames.includes(host)) {
    assert.ok(!doctor.stdout.includes("has no " + host), doctor.stdout);
    if (nativeAssets) assert.doesNotMatch(doctor.stdout, /ENOENT|ships no unkernel-vz/, doctor.stdout);
  }
  const guest = await fabric("run", "--preset", "portable", "--no-project", "--cpus", "1", "--memory-mib", "256", "uname", "-sm");
  assert.match(guest.stdout, /^Linux [a-zA-Z0-9_]+\s*$/);
  console.log(`Verified npm exec, all ${publishedNames.length} packages and guest boot on loopback.`);
  if (values.serve) {
    console.log("npm " + command.join(" ") + " doctor");
    console.log("Press Ctrl-C to stop serving these temporary package URLs.");
    if (!stop.signal.aborted) await once(stop.signal, "abort");
  }
} catch (error) {
  if (!stop.signal.aborted || error.name !== "AbortError") throw error;
  process.exitCode = 1;
} finally {
  const closed = server[Symbol.asyncDispose]();
  server.closeAllConnections();
  await closed;
  rmSync(scratch, { recursive: true, force: true });
}
