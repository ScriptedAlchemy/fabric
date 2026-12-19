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
import { published } from "./package-scope.mjs";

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
  for (const pkg of packPackages(join(scratch, "packages"), { preview: { origin, repository, sha }, macAssets: process.env.FABRIC_MAC_ASSETS })) {
    if (process.env.FABRIC_MAC_ASSETS && pkg.name === "@fabric/cli") {
      const paths = new Set(pkg.files.map(file => file.path));
      for (const file of ["remote/node/native/darwin-arm64/unkernel-vz", "remote/node/native/manifest.json",
        "remote/node/native/NOTICES.txt", "setup/native/vm-image/LGPL-2.1.txt", "setup/build/native-vm/arm64/Image",
        "setup/build/native-vm/arm64/manifest.json", "setup/build/native-vm/arm64/initramfs.cpio.gz"]) {
        assert.ok(paths.has(file), "Missing preview artifact " + file);
      }
    }
    files.set(path(pkg.name), pkg);
  }
  const url = origin + path("@fabric/cli");
  const command = ["exec", "--yes", "--ignore-scripts", "--package=" + url, "--", "fabric"];
  const env = { ...process.env, FABRIC_HOME: join(scratch, "home"), npm_config_cache: join(scratch, "cache") };
  for (const key of ["UNKERNEL_BUILD_DIR", "UNKERNEL_KERNEL_FILE", "FABRIC_NATIVE_IMAGE_DIR", "NODE_PATH"]) delete env[key];
  env.PATH = env.PATH.split(delimiter).filter(dir => !dir.endsWith("/node_modules/.bin")).join(delimiter);
  const fabric = (...args) => promisify(execFile)("npm", ["--prefix", scratch, ...command, ...args], {
    cwd: scratch, env, signal: stop.signal,
  });
  const doctor = await fabric("doctor");
  assert.ok(doctor.stdout.includes(`Fabric 0.0.0-preview.${sha} from the installed package at `), doctor.stdout);
  assert.deepEqual([...fetched].sort(), published.map(name => "@fabric/" + name).sort());
  const guest = await fabric("run", "--preset", "portable", "--no-project", "--cpus", "1", "--memory-mib", "256", "uname", "-sm");
  assert.match(guest.stdout, /^Linux [a-zA-Z0-9_]+\s*$/);
  console.log("Verified npm exec, all eight packages and guest boot on loopback.");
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
