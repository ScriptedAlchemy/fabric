// Build native artifacts after Rsbuild and record their digests for this platform.
// The local macOS backend uses unkernel-vz.
//   node scripts/build-native.mjs [dist directory]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.argv[2] ?? process.env.UNKERNEL_BUILD_DIR ?? join(root, "dist"));
const key = `${process.platform}-${process.arch}`;
const out = join(dist, "node/native", key);
const manifestPath = join(dist, "node/native/manifest.json");
if (!existsSync(join(dist, "node/mf-manifest.json"))) throw new Error(`Build the federation remote into ${dist} first`);
mkdirSync(out, { recursive: true });

const targets = {
  darwin: [
    ...(process.arch === "arm64" ? [{
      name: "unkernel-vz", file: "unkernel-vz",
      command: ["xcrun", "swiftc", "-O", "-target", "arm64-apple-macos11.0", join(root, "native/vz/unkernel-vz.swift")],
      entitlements: join(root, "native/vz/unkernel-vz.entitlements"),
    }] : []),
  ],
}[process.platform] ?? [];

const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
manifest[key] = {};
for (const target of targets) {
  if (target.when && !existsSync(target.when)) {
    console.log(`skip ${target.name}: ${target.when} not found`);
    continue;
  }
  const path = join(out, target.file);
  const [compiler, ...args] = target.command;
  execFileSync(compiler, [...args, "-o", path], { stdio: "inherit" });
  if (target.entitlements) {
    execFileSync("codesign", ["--force", "--sign", "-", "--entitlements", target.entitlements, path], { stdio: "inherit" });
    execFileSync("codesign", ["--verify", "--strict", path], { stdio: "inherit" });
  }
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  manifest[key][target.name] = { file: target.file, sha256, ...(target.abi && { abi: process.versions.modules }) };
  console.log(`${key}/${target.file} ${sha256}`);
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
