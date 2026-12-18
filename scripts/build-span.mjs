import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { federationDirectory } from "./federation-inputs.mjs";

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

function compilerWorks(compiler) {
  return spawnSync(compiler, ["--version"], { encoding: "utf8" }).status === 0;
}

function buildShimNative(out, name, sourceFiles, compiler, args = []) {
  mkdirSync(out, { recursive: true });
  const target = join(out, name);
  execFileSync(compiler, [...args, "-static", "-s", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-pthread",
    ...sourceFiles.map(file => join(source, "shim", file)), "-o", target], { stdio: "inherit" });
  return target;
}

function buildShimDocker(out, name, sourceFiles) {
  const recipe = readFileSync(join(root, "native/vm-image/Dockerfile"), "utf8");
  const image = /^ARG DEBIAN_IMAGE=(\S+)$/m.exec(recipe)?.[1];
  if (!image) throw new Error("The native VM recipe does not pin DEBIAN_IMAGE.");
  mkdirSync(out, { recursive: true });
  const target = join(out, name);
  const nativeArm64 = process.arch === "arm64";
  const compiler = nativeArm64 ? "cc" : "aarch64-linux-gnu-gcc";
  const packages = nativeArm64 ? "gcc libc6-dev" : "gcc-aarch64-linux-gnu libc6-dev-arm64-cross";
  const command = [
    "sh", "-ec",
    `apt-get update && apt-get install -y --no-install-recommends ${packages} && ` +
      `${compiler} -static -s -std=c11 -O2 -Wall -Wextra -Werror -pthread ` +
      sourceFiles.map(file => `/src/shim/${file}`).join(" ") + ` -o /out/${name}`,
  ];
  execFileSync("docker", ["run", "--rm", "--network", "host",
    "--volume", `${source}:/src:ro`, "--volume", `${out}:/out`, image, ...command], { stdio: "inherit" });
  return target;
}

function buildShim(out, name, sourceFiles) {
  const configured = process.env.FABRIC_SPAN_SHIM_CC;
  if (configured && compilerWorks(configured)) return buildShimNative(out, name, sourceFiles, configured);
  if (process.platform === "linux" && process.arch === "arm64" && compilerWorks("cc")) {
    return buildShimNative(out, name, sourceFiles, "cc");
  }
  if (compilerWorks("aarch64-linux-gnu-gcc")) {
    return buildShimNative(out, name, sourceFiles, "aarch64-linux-gnu-gcc");
  }
  if (spawnSync("zig", ["version"]).status === 0) {
    return buildShimNative(out, name, sourceFiles, "zig", ["cc", "-target", "aarch64-linux-musl"]);
  }
  if (spawnSync("docker", ["version", "--format", "{{.Server.Version}}"]).status === 0) {
    return buildShimDocker(out, name, sourceFiles);
  }
  throw new Error("needs aarch64-linux-gnu-gcc, Docker or Zig to build the static Span shims");
}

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
  const shimOut = join(source, "shim");
  const stub = buildShim(shimOut, "stub.bin", ["protocol.c", "stub.c"]);
  const start = buildShim(shimOut, "start.bin", ["protocol.c", "start.c"]);
  const artifacts = Object.fromEntries([["fabric-span", "."], ["mix-work", "./mix-work"]].map(([name, pkg]) => {
    const tags = name === "fabric-span" ? ["span_shim"] : [];
    const version = goBuild(pkg, out, name, tags);
    const sha256 = createHash("sha256").update(readFileSync(join(out, name))).digest("hex");
    const file = `linux-arm64/${name}`;
    console.log(`span/${file} ${sha256} ${version}`);
    return [name, { file, sha256, go: version }];
  }));
  for (const [name, path] of [["span-stub", stub], ["span-start", start]]) {
    const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    const file = `linux-arm64/${name}`;
    copyFileSync(path, join(out, name));
    console.log(`span/${file} ${sha256} static-c`);
    artifacts[name] = { file, sha256, kind: "static-c" };
  }
  writeFileSync(join(dist, "span/manifest.json"), JSON.stringify({ "linux-arm64": artifacts }, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildSpan(resolve(process.argv[2] ?? federationDirectory));
}
