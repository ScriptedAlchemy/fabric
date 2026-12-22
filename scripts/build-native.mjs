// Build native artifacts after Rsbuild and record their digests for this platform.
// On ARM64 Linux the RoCEv2 root helper and peer addon link
// libibverbs and librdmacm dynamically, so a host without them still starts and uses pinned TLS.
//   node scripts/build-native.mjs [dist directory] [--when-built | --helpers-only]
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkGlibcVersions, helperSourceDigest } from "./native-image-check.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const directory = process.argv.slice(2).find(argument => !argument.startsWith("--"));
const dist = resolve(directory ?? (await import("./federation-inputs.mjs")).federationDirectory);
const key = `${process.platform}-${process.arch}`;
const nodeHeaders = resolve(dirname(process.execPath), "../include/node");
const out = join(dist, "node/native", key);
const manifestPath = join(dist, "node/native/manifest.json");
// `npm test` passes --when-built, so a clone with no federation build still runs its source tests.
const whenBuilt = process.argv.includes("--when-built");
const helpersOnly = process.argv.includes("--helpers-only");
const peerSanitizer = helpersOnly ? undefined : process.env.FABRIC_PEER_SANITIZER;
if (peerSanitizer !== undefined && !["address,undefined", "thread"].includes(peerSanitizer)) {
  throw new Error("FABRIC_PEER_SANITIZER must be address,undefined or thread");
}
if (!helpersOnly && !existsSync(join(dist, "node/mf-manifest.json"))) {
  if (whenBuilt) process.exit(0);
  throw new Error(`Build the federation remote into ${dist} first`);
}
if (!helpersOnly) execFileSync(process.execPath, [join(root, "scripts/build-span.mjs"), dist], { stdio: "inherit" });
if (!helpersOnly) execFileSync(process.execPath, [join(root, "scripts/build-bazel.mjs"), dist], { stdio: "inherit" });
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
    "-import-objc-header", join(scratch.path, "network.h"), archive,
    // The debug map would name this machine's temporary directory.
    "-Xlinker", "-S", "-o", path], { stdio: "inherit" });
  // The release refuses such a path too, but only after a merge.
  const linked = readFileSync(path);
  for (const local of [scratch.path, root]) if (linked.includes(local)) throw new Error(`unkernel-vz names the build directory ${local}`);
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
if (helpersOnly && rdma && (rdma.status !== 0 || !existsSync(join(nodeHeaders, "node_api.h")))) {
  throw new Error(`The RoCEv2 helper and peer addon need the libibverbs and librdmacm development files and Node's headers in ${nodeHeaders}`);
}
const stripBuildPaths = `-ffile-prefix-map=${root}=.`;
const targets = {
  linux: rdma?.status === 0 ? [{
    name: "fabric-rdma", file: "fabric-rdma",
    command: ["cc", "-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", stripBuildPaths,
      join(root, "native/rdma/fabric-rdma.c"), join(root, "native/rdma/writeback.c"), ...rdma.stdout.trim().split(/\s+/)],
  }, ...(existsSync(join(nodeHeaders, "node_api.h")) ? [{
    name: "fabric-peer-link", file: "fabric-peer-link.node",
    command: [peerSanitizer ? "gcc" : "cc", "-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", "-shared", "-fPIC", stripBuildPaths, "-I", nodeHeaders,
      ...(peerSanitizer ? ["-g", "-fno-omit-frame-pointer", `-fsanitize=${peerSanitizer}`] : []),
      ...["engine.c", "addon.c", "path.c", "locks.c", "owners.c"].map(file => join(root, "native/peer-link", file)), ...rdma.stdout.trim().split(/\s+/)],
  }] : [])] : [],
  darwin: process.arch === "arm64" ? [{ name: "unkernel-vz", file: "unkernel-vz", build: buildVz }] : [],
}[process.platform] ?? [];
if (peerSanitizer && !targets.some(target => target.name === "fabric-peer-link")) {
  throw new Error("The peer sanitizer build needs Linux ARM64, Node headers and RDMA development files");
}

const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
manifest[key] = {};
for (const target of targets) {
  const path = join(out, target.file);
  if (target.build) target.build(path);
  else {
    const [compiler, ...args] = target.command;
    execFileSync(compiler, [...args, "-o", path], { stdio: "inherit" });
  }
  if (helpersOnly && key === "linux-arm64") {
    const versions = execFileSync("readelf", ["--version-info", "--wide", path], {
      encoding: "utf8", env: { ...process.env, LC_ALL: "C" },
    });
    checkGlibcVersions(target.file, versions);
  }
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  manifest[key][target.name] = { file: target.file, sha256, source: helperSourceDigest(root, target.name) };
  console.log(`${key}/${target.file} ${sha256}`);
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
