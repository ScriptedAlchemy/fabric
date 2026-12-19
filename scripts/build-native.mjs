// Build native artifacts after Rsbuild and record their digests for this platform.
// The local macOS backend uses unkernel-vz.
//   node scripts/build-native.mjs [dist directory] [--when-built | --vz-only]
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeSourceDigest } from "./native-image-check.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const directory = process.argv.slice(2).find(argument => !argument.startsWith("--"));
const dist = resolve(directory ?? (await import("./federation-inputs.mjs")).federationDirectory);
const key = `${process.platform}-${process.arch}`;
const nodeHeaders = resolve(dirname(process.execPath), "../include/node");
const out = join(dist, "node/native", key);
const manifestPath = join(dist, "node/native/manifest.json");
// `npm test` passes --when-built, so a clone with no federation build still runs its source tests.
const whenBuilt = process.argv.includes("--when-built");
// A packed release already ships the published Linux Span assets.
const vzOnly = process.argv.includes("--vz-only");
if (vzOnly && key !== "darwin-arm64") throw new Error("--vz-only needs ARM64 macOS");
const peerSanitizer = vzOnly ? undefined : process.env.FABRIC_PEER_SANITIZER;
if (peerSanitizer !== undefined && !["address,undefined", "thread"].includes(peerSanitizer)) {
  throw new Error("FABRIC_PEER_SANITIZER must be address,undefined or thread");
}
if (!vzOnly && !existsSync(join(dist, "node/mf-manifest.json"))) {
  if (whenBuilt) process.exit(0);
  throw new Error(`Build the federation remote into ${dist} first`);
}
// Managed updates run the previous installer's --vz-only step against the new package.
if (vzOnly && dist === resolve(root, "../remote") && existsSync(manifestPath)) {
  const helper = join(out, "unkernel-vz");
  const record = JSON.parse(readFileSync(manifestPath, "utf8"))[key]?.["unkernel-vz"];
  if (record?.file !== "unkernel-vz" || record.sha256 !== createHash("sha256").update(readFileSync(helper)).digest("hex")) {
    throw new Error("Invalid packaged unkernel-vz helper");
  }
  execFileSync("codesign", ["--verify", "--strict", helper], { stdio: "inherit" });
  process.exit(0);
}
if (!vzOnly) execFileSync(process.execPath, [join(root, "scripts/build-span.mjs"), dist], { stdio: "inherit" });
if (!vzOnly) execFileSync(process.execPath, [join(root, "scripts/build-bazel.mjs"), dist], { stdio: "inherit" });
mkdirSync(out, { recursive: true });

function buildVz(path) {
  const source = join(root, "native/vz");
  using scratch = mkdtempDisposableSync(join(tmpdir(), "fabric-vz-"));
  const archive = join(scratch.path, "network.a");
  // Link the network stack into the signed launcher. Only this binary leaves the build.
  execFileSync(process.env.GO ?? "go", ["build", "-mod=readonly", "-buildvcs=false", "-trimpath",
    "-buildmode=c-archive", "-ldflags=-s -w", "-o", archive, "."], {
    cwd: join(source, "network"), stdio: "inherit",
    env: { ...process.env, CGO_ENABLED: "1", GOOS: "darwin", GOARCH: "arm64", GOFLAGS: "", GOWORK: "off",
      GOTOOLCHAIN: "local", MACOSX_DEPLOYMENT_TARGET: "13.0",
      ...(process.env.npm_config_offline === "true" && { GOPROXY: "off" }) },
  });
  execFileSync("xcrun", ["swiftc", "-O", "-target", "arm64-apple-macos13.0", join(source, "unkernel-vz.swift"),
    "-import-objc-header", join(scratch.path, "network.h"), archive, "-o", path], { stdio: "inherit" });
  execFileSync("codesign", ["--force", "--sign", "-", "--entitlements", join(source, "unkernel-vz.entitlements"), path],
    { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--strict", path], { stdio: "inherit" });
}

// The helper needs the verbs and connection-manager development files. For OpenSSL it needs only the runtime
// library: without the development package it declares what it uses and links libcrypto.so.3 by name.
const pkgConfig = (...names) => spawnSync("pkg-config", ["--cflags", "--libs", ...names], { encoding: "utf8" });
const rdma = process.platform === "linux" && process.arch === "arm64" ? (() => {
  const verbs = pkgConfig("libibverbs", "librdmacm");
  if (verbs.status !== 0) return verbs;
  const crypto = pkgConfig("libcrypto");
  return { status: 0, stdout: `${verbs.stdout.trim()} ${crypto.status === 0 ? crypto.stdout.trim() : "-l:libcrypto.so.3"}` };
})() : undefined;
const targets = {
  linux: rdma?.status === 0 ? [{
    name: "fabric-rdma", file: "fabric-rdma",
    command: ["cc", "-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread",
      join(root, "native/rdma/fabric-rdma.c"), ...rdma.stdout.trim().split(/\s+/)],
  }, ...(existsSync(join(nodeHeaders, "node_api.h")) ? [{
    name: "fabric-peer-link", file: "fabric-peer-link.node",
    command: [peerSanitizer ? "gcc" : "cc", "-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", "-shared", "-fPIC", "-I", nodeHeaders,
      ...(peerSanitizer ? ["-g", "-fno-omit-frame-pointer", `-fsanitize=${peerSanitizer}`] : []),
      ...["engine.c", "addon.c", "path.c", "locks.c"].map(file => join(root, "native/peer-link", file)), ...rdma.stdout.trim().split(/\s+/)],
  }] : [])] : [],
  darwin: process.arch === "arm64" ? [{ name: "unkernel-vz", file: "unkernel-vz", build: buildVz, source: join(root, "native/vz") }] : [],
}[process.platform] ?? [];
if (peerSanitizer && !targets.some(target => target.name === "fabric-peer-link")) {
  throw new Error("The peer sanitizer build needs Linux ARM64, Node headers and RDMA development files");
}

const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
manifest[key] = vzOnly ? (manifest[key] ?? {}) : {};
for (const target of targets) {
  const path = join(out, target.file);
  if (target.build) target.build(path);
  else {
    const [compiler, ...args] = target.command;
    execFileSync(compiler, [...args, "-o", path], { stdio: "inherit" });
  }
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  // The packer refuses a helper whose recorded sources differ from the ones it ships.
  manifest[key][target.name] = { file: target.file, sha256, ...(target.source && { source: nativeSourceDigest(target.source) }) };
  console.log(`${key}/${target.file} ${sha256}`);
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
