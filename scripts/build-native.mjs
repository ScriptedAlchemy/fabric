// Compile the native artifacts this host supports into the Node remote and
// record their digests in native/manifest.json. Run after build:federation on
// every host platform the remote should serve.
//   node scripts/build-native.mjs [dist directory]
// Linux: pager.node (userfaultfd), rdma-link (libibverbs, when its header exists).
// macOS: pager.node (Mach VM), metal-codec.node and unkernel-vz (Apple Silicon).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const dist = resolve(process.argv[2] ?? process.env.UNKERNEL_BUILD_DIR ?? join(root, "dist"));
const nodeInclude = process.env.NODE_INCLUDE ?? resolve(dirname(process.execPath), "../include/node");
const key = `${process.platform}-${process.arch}`;
const out = join(dist, "node/native", key);
const manifestPath = join(dist, "node/native/manifest.json");
if (!existsSync(join(dist, "node/mf-manifest.json"))) throw new Error(`Build the federation remote into ${dist} first`);
if (!existsSync(join(nodeInclude, "node.h"))) throw new Error(`Set NODE_INCLUDE to the directory with node.h (tried ${nodeInclude})`);
mkdirSync(out, { recursive: true });

// Homebrew links Node to system libuv and omits uv.h from its Node headers.
const uvInclude = process.platform === "darwin" && !existsSync(join(nodeInclude, "uv.h"))
  ? [`-I${execFileSync("pkg-config", ["--variable=includedir", "libuv"], { encoding: "utf8" }).trim()}`] : [];

const targets = {
  linux: [
    { name: "pager", file: "pager.node", abi: true, command: ["c++", "-std=c++20", "-O2", "-shared", "-fPIC", "-pthread",
      `-I${nodeInclude}`, join(root, "native/pager.cc"),
      // With libibverbs present the pager also carries pages over RDMA itself.
      ...(existsSync("/usr/include/infiniband/verbs.h") ? ["-libverbs"] : [])] },
    ...(process.arch === "arm64" ? [{
      name: "cluster-run", file: "cluster-run", when: "/usr/include/libfdt.h",
      command: ["cc", "-O2", "-pthread", ...["cluster-run", "board", "vcpu", "clock", "coherence", "tlbi"]
        .map(name => join(root, "third_party/unkernel/tools/kvm-fabric", name + ".c")), "-lfdt", "-ldl"],
    }] : []),
    { name: "rdma-link", file: "rdma-link", when: "/usr/include/infiniband/verbs.h",
      command: ["c++", "-std=c++20", "-O2", join(root, "native/rdma-link.cc"), "-libverbs"] },
  ],
  darwin: [
    ...(process.arch === "arm64" ? [{
      name: "unkernel-vz", file: "unkernel-vz",
      command: ["xcrun", "swiftc", "-O", "-target", "arm64-apple-macos11.0", join(root, "third_party/unkernel/tools/unkernel-vz.swift")],
      entitlements: join(root, "third_party/unkernel/tools/unkernel-vz.entitlements"),
    }] : []),
    { name: "pager", file: "pager.node", abi: true, command: ["xcrun", "clang++", "-std=c++20", "-O2",
      "-bundle", "-undefined", "dynamic_lookup", "-lcompression", ...uvInclude, `-I${nodeInclude}`, join(root, "native/pager.cc")] },
    { name: "metal-codec", file: "metal-codec.node", abi: true, command: ["xcrun", "clang++", "-O3", "-std=c++17", "-fobjc-arc",
      "-DMETAL_CODEC_ADDON", `-I${nodeInclude}`, "-framework", "Foundation", "-framework", "Metal", "-lcompression",
      "-bundle", "-undefined", "dynamic_lookup", join(root, "native/metal-codec.mm")] },
  ],
}[process.platform] ?? [];

const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
manifest[key] = {};
if (["darwin", "linux"].includes(process.platform)) {
  targets.push({ name: "kvm-pair-launcher", file: "native-kvm-pair.py", source: join(root, "demos/cluster/native-kvm-pair.py") });
}
for (const target of targets) {
  if (target.when && !existsSync(target.when)) {
    console.log(`skip ${target.name}: ${target.when} not found`);
    continue;
  }
  const path = join(out, target.file);
  if (target.source) copyFileSync(target.source, path);
  else {
    const [compiler, ...args] = target.command;
    execFileSync(compiler, [...args, "-o", path], { stdio: "inherit" });
  }
  if (target.entitlements) {
    execFileSync("codesign", ["--force", "--sign", "-", "--entitlements", target.entitlements, path], { stdio: "inherit" });
    execFileSync("codesign", ["--verify", "--strict", path], { stdio: "inherit" });
  }
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  manifest[key][target.name] = { file: target.file, sha256, ...(target.abi && { abi: process.versions.modules }) };
  console.log(`${key}/${target.file} ${sha256}`);
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
if (existsSync(join(dist, "lab/mf-manifest.json"))) cpSync(join(dist, "node/native"), join(dist, "lab/native"), { recursive: true });
