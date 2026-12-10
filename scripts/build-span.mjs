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

/** Build the same static Linux ARM64 binary for Wasm and native ARM64 guests. */
function buildSpan(dist) {
  const tool = toolchain();
  if (!tool) throw new Error(spanBuildUnavailable());
  const out = join(dist, "span/linux-arm64");
  const flags = ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid="];
  const packages = [".", "./mix-work"];
  mkdirSync(out, { recursive: true });
  let version;
  if (tool === "docker") {
    version = dockerGo([...flags, "-o", "/output/", ...packages], { out, encoding: "utf8" });
  } else {
    const env = { ...agentEnv, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "arm64" };
    execFileSync(go, [...flags, "-o", out + "/", ...packages], { cwd: source, env, stdio: "inherit" });
    version = execFileSync(go, ["env", "GOVERSION"], { env, encoding: "utf8" });
  }
  version = version.trim();
  const artifacts = Object.fromEntries(["fabric-span", "mix-work"].map(name => {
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
