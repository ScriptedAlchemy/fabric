import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { federationDirectory } from "./federation-inputs.mjs";
import { root } from "./package-scope.mjs";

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

function dockerGo(args, { out, encoding, arch = "arm64" }) {
  const recipe = readFileSync(join(root, "native/vm-image/Dockerfile"), "utf8");
  const image = /^ARG GO_IMAGE=(\S+)$/m.exec(recipe)?.[1];
  if (!image) throw new Error("The native VM recipe does not pin GO_IMAGE.");
  const name = `${process.env.FABRIC_SPAN_CONTAINER_PREFIX ?? "fabric-span"}-${randomUUID()}`;
  const env = ["--env", "GOFLAGS=", "--env", "GOTOOLCHAIN=local", "--env", "GOCACHE=/tmp/go-cache", "--env", "CGO_ENABLED=0"];
  const build = out ? ["--volume", `${out}:/output`, "--env", "GOOS=linux", "--env", `GOARCH=${arch}`] : [];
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

/** Build the package at `pkg`, relative to native/span, as a static Linux program at `out/name`. */
function goBuild(pkg, out, name, { tags = [], arch = "arm64" } = {}) {
  const tool = toolchain();
  if (!tool) throw new Error(spanBuildUnavailable());
  const flags = ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=", ...tags.map(tag => `-tags=${tag}`)];
  mkdirSync(out, { recursive: true });
  if (tool === "docker") return dockerGo([...flags, "-o", `/output/${name}`, pkg], { out, arch, encoding: "utf8" }).trim();
  const env = { ...agentEnv, CGO_ENABLED: "0", GOOS: "linux", GOARCH: arch };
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

// Guest architectures by container name, with the names each C toolchain uses.
const shimTargets = {
  arm64: { node: "arm64", triple: "aarch64-linux-gnu", zig: "aarch64-linux-musl", packages: "gcc-aarch64-linux-gnu libc6-dev-arm64-cross" },
  amd64: { node: "x64", triple: "x86_64-linux-gnu", zig: "x86_64-linux-musl", packages: "gcc-x86-64-linux-gnu libc6-dev-amd64-cross" },
};

function buildShimDocker(out, name, sourceFiles, target) {
  const recipe = readFileSync(join(root, "native/vm-image/kernel.Dockerfile"), "utf8");
  const image = /^ARG DEBIAN_IMAGE=(\S+)$/m.exec(recipe)?.[1];
  if (!image) throw new Error("The native VM recipe does not pin DEBIAN_IMAGE.");
  mkdirSync(out, { recursive: true });
  const native = process.arch === target.node;
  const compiler = native ? "cc" : `${target.triple}-gcc`;
  const packages = native ? "gcc libc6-dev" : target.packages;
  const command = [
    "sh", "-ec",
    `apt-get update && apt-get install -y --no-install-recommends ${packages} && ` +
      `${compiler} -static -s -std=c11 -O2 -Wall -Wextra -Werror -pthread ` +
      sourceFiles.map(file => `/src/shim/${file}`).join(" ") + ` -o /out/${name}`,
  ];
  execFileSync("docker", ["run", "--rm", "--network", "host",
    "--volume", `${source}:/src:ro`, "--volume", `${out}:/out`, image, ...command], { stdio: "inherit" });
  return join(out, name);
}

/** How this host can build a static C program for `arch`, or undefined when it cannot. */
function shimBuilder(arch) {
  const target = shimTargets[arch];
  const configured = arch === "arm64" ? process.env.FABRIC_SPAN_SHIM_CC : process.env.FABRIC_SPAN_SHIM_CC_AMD64;
  const native = (compiler, args) => (out, name, files) => buildShimNative(out, name, files, compiler, args);
  if (configured && compilerWorks(configured)) return native(configured);
  if (process.platform === "linux" && process.arch === target.node && compilerWorks("cc")) return native("cc");
  if (compilerWorks(`${target.triple}-gcc`)) return native(`${target.triple}-gcc`);
  if (spawnSync("zig", ["version"]).status === 0) return native("zig", ["cc", "-target", target.zig]);
  if (spawnSync("docker", ["version", "--format", "{{.Server.Version}}"]).status === 0) {
    return (out, name, files) => buildShimDocker(out, name, files, target);
  }
}

export function buildMapwrite(out, arch = "arm64") {
  goBuild("./test/mapwrite", out, "mapwrite", { arch });
  return join(out, "mapwrite");
}

/** Build the static guest program that exercises fcntl record locks. */
export function buildLockProof(out) {
  goBuild("./test/lockproof", out, "lockproof");
  return join(out, "lockproof");
}

/** Build the agent with the proof's test-only roles, hub-local, wait-status and spawn-loop, into `out/span-proof`. */
export function buildSpanProof(out, arch = "arm64") {
  goBuild(".", out, "span-proof", { tags: ["spanproof"], arch });
  return join(out, "span-proof");
}

function buildAgent(dist, arch, buildShim) {
  const directory = `linux-${arch}`;
  const out = join(dist, "span", directory);
  const shimOut = join(source, "shim");
  const stub = buildShim(shimOut, `stub-${arch}.bin`, ["protocol.c", "stub.c"]);
  const start = buildShim(shimOut, `start-${arch}.bin`, ["protocol.c", "start.c"]);
  const programs = [["fabric-span", ".", ["span_shim"]], ...(arch === "arm64" ? [["mix-work", "./mix-work", []]] : [])];
  const artifacts = Object.fromEntries(programs.map(([name, pkg, tags]) => {
    const version = goBuild(pkg, out, name, { tags, arch });
    const sha256 = createHash("sha256").update(readFileSync(join(out, name))).digest("hex");
    const file = `${directory}/${name}`;
    console.log(`span/${file} ${sha256} ${version}`);
    return [name, { file, sha256, go: version }];
  }));
  for (const [name, path] of [["span-stub", stub], ["span-start", start]]) {
    const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    const file = `${directory}/${name}`;
    copyFileSync(path, join(out, name));
    console.log(`span/${file} ${sha256} static-c`);
    artifacts[name] = { file, sha256, kind: "static-c" };
  }
  return artifacts;
}

/**
 * Build the span agent for each guest architecture, and the mixed benchmark's helper for ARM64. Wasm guests run the
 * ARM64 agent, so it is required. A host that cannot link AMD64 programs leaves that agent out of the manifest.
 */
function buildSpan(dist) {
  const arm64 = shimBuilder("arm64");
  if (!arm64) throw new Error("needs aarch64-linux-gnu-gcc, Docker or Zig to build the static Span shims");
  const manifest = { "linux-arm64": buildAgent(dist, "arm64", arm64) };
  const amd64 = shimBuilder("amd64");
  if (amd64) manifest["linux-amd64"] = buildAgent(dist, "amd64", amd64);
  else {
    rmSync(join(dist, "span/linux-amd64"), { recursive: true, force: true });
    console.warn("Skipped the linux/amd64 span agent. It needs x86_64-linux-gnu-gcc, Docker or Zig.");
  }
  writeFileSync(join(dist, "span/manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildSpan(resolve(process.argv[2] ?? federationDirectory));
}
