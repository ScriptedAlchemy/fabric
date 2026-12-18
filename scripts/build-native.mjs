// Build native artifacts after Rsbuild and record their digests for this platform.
// The local macOS backend uses unkernel-vz.
//   node scripts/build-native.mjs [dist directory] [--when-built | --vz-only]
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
if (!existsSync(join(dist, "node/mf-manifest.json"))) {
  if (whenBuilt) process.exit(0);
  throw new Error(`Build the federation remote into ${dist} first`);
}
if (!vzOnly) execFileSync(process.execPath, [join(root, "scripts/build-span.mjs"), dist], { stdio: "inherit" });
if (!vzOnly) execFileSync(process.execPath, [join(root, "scripts/build-bazel.mjs"), dist], { stdio: "inherit" });
mkdirSync(out, { recursive: true });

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
  darwin: [
    ...(process.arch === "arm64" ? [{
      name: "unkernel-vz", file: "unkernel-vz",
      command: ["xcrun", "swiftc", "-O", "-target", "arm64-apple-macos11.0", join(root, "native/vz/unkernel-vz.swift")],
      entitlements: join(root, "native/vz/unkernel-vz.entitlements"),
    }] : []),
  ],
}[process.platform] ?? [];
if (peerSanitizer && !targets.some(target => target.name === "fabric-peer-link")) {
  throw new Error("The peer sanitizer build needs Linux ARM64, Node headers and RDMA development files");
}

const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
manifest[key] = vzOnly ? (manifest[key] ?? {}) : {};
for (const target of targets) {
  const path = join(out, target.file);
  const [compiler, ...args] = target.command;
  execFileSync(compiler, [...args, "-o", path], { stdio: "inherit" });
  if (target.entitlements) {
    execFileSync("codesign", ["--force", "--sign", "-", "--entitlements", target.entitlements, path], { stdio: "inherit" });
    execFileSync("codesign", ["--verify", "--strict", path], { stdio: "inherit" });
  }
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  manifest[key][target.name] = { file: target.file, sha256 };
  console.log(`${key}/${target.file} ${sha256}`);
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
