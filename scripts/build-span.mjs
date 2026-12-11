import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "native/span");
const go = process.env.GO ?? "go";
const agentEnv = { ...process.env, GOFLAGS: "", GOTOOLCHAIN: "local" };

function toolchain() {
  if (spawnSync(go, ["env", "GOVERSION"], { env: agentEnv }).status === 0) return "local";
  if (process.platform === "linux" && spawnSync("docker", ["version", "--format", "{{.Server.Version}}"]).status === 0) {
    return "docker";
  }
}

export function spanBuildUnavailable() {
  return toolchain() ? undefined : "needs Go or Docker on Linux";
}

function dockerGo(args, { out, encoding }) {
  const recipe = readFileSync(join(root, "native/vm-image/Dockerfile"), "utf8");
  const image = /^ARG GO_IMAGE=(\S+)$/m.exec(recipe)?.[1];
  if (!image) throw new Error("The native VM recipe does not pin GO_IMAGE.");
  const name = `${process.env.FABRIC_SPAN_CONTAINER_PREFIX ?? "fabric-span"}-${randomUUID()}`;
  const env = ["--env", "GOFLAGS=", "--env", "GOTOOLCHAIN=local", "--env", "GOCACHE=/tmp/go-cache", "--env", "CGO_ENABLED=0"];
  const build = out ? ["--volume", `${out}:/output`, "--env", "GOOS=linux", "--env", "GOARCH=arm64"] : [];
  const command = out ? ["sh", "-ec", 'go "$@"; go env GOVERSION', "span-go", ...args] : ["go", ...args];
  return execFileSync("docker", ["run", "--rm", "--name", name, "--network", "none",
    "--user", `${process.getuid()}:${process.getgid()}`, "--volume", `${source}:/src:ro`, "--workdir", "/src",
    ...env, ...build, image, ...command], { encoding, stdio: ["ignore", "pipe", "inherit"] });
}

export function testSpanGo() {
  const tool = toolchain();
  if (tool === "docker") return dockerGo(["test", "./..."], { encoding: "utf8" });
  if (!tool) throw new Error(spanBuildUnavailable());
  return execFileSync(go, ["test", "./..."], { cwd: source, env: agentEnv, encoding: "utf8" });
}

/** Build the package at `pkg`, relative to native/span, as a static Linux ARM64 program at `out/name`. */
function goBuild(pkg, out, name, tags = []) {
  const tool = toolchain();
  if (!tool) throw new Error(spanBuildUnavailable());
  const flags = ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=", ...tags.map(tag => `-tags=${tag}`)];
  mkdirSync(out, { recursive: true });
  if (tool === "docker") return dockerGo([...flags, "-o", `/output/${name}`, pkg], { out, encoding: "utf8" }).trim();
  const env = { ...agentEnv, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "arm64" };
  execFileSync(go, [...flags, "-o", join(out, name), pkg], { cwd: source, env, stdio: "inherit" });
  return execFileSync(go, ["env", "GOVERSION"], { env, encoding: "utf8" }).trim();
}

/** Build the test program that writes a file through a shared writable mapping into `out/mapwrite`. */
export function buildMapwrite(out) {
  goBuild("./test/mapwrite", out, "mapwrite");
  return join(out, "mapwrite");
}

/** Build the static guest program that exercises fcntl record locks. */
export function buildLockProof(out) {
  goBuild("./test/lockproof", out, "lockproof");
  return join(out, "lockproof");
}

/** Build the agent with the proof's test-only roles, hub-local, wait-status and spawn-loop, into `out/span-proof`. */
export function buildSpanProof(out) {
  goBuild(".", out, "span-proof", ["spanproof"]);
  return join(out, "span-proof");
}

/** Build the span agent and the mixed benchmark's helper as static Linux ARM64 programs for Wasm and native ARM64 guests. */
function buildSpan(dist) {
  const out = join(dist, "span/linux-arm64");
  const artifacts = Object.fromEntries([["fabric-span", "."], ["mix-work", "./mix-work"]].map(([name, pkg]) => {
    const version = goBuild(pkg, out, name);
    const sha256 = createHash("sha256").update(readFileSync(join(out, name))).digest("hex");
    const file = `linux-arm64/${name}`;
    console.log(`span/${file} ${sha256} ${version}`);
    return [name, { file, sha256, go: version }];
  }));
  writeFileSync(join(dist, "span/manifest.json"), JSON.stringify({ "linux-arm64": artifacts }, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildSpan(resolve(process.argv[2] ?? process.env.UNKERNEL_BUILD_DIR ?? join(root, "dist")));
}
