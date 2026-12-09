import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const headers = resolve(dirname(process.execPath), "../include/node");
const artifact = resolve(process.argv[2] ?? root + "build/peer-link/fabric-peer-link.node");
const frameTest = process.argv[3];
if (process.platform !== "linux" || !existsSync(resolve(headers, "node_api.h"))) {
  throw new Error("The peer-link experiment needs Linux and the running Node installation's headers");
}

const pkg = (...args) => execFileSync("pkg-config", args, { encoding: "utf8" }).trim().split(/\s+/);
const crypto = spawnSync("pkg-config", ["--exists", "libcrypto"]).status === 0
  ? pkg("--cflags", "--libs", "libcrypto")
  : ["-l:libcrypto.so.3"];
mkdirSync(dirname(artifact), { recursive: true });
const flags = ["-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread"];
const libraries = [...pkg("--cflags", "--libs", "libibverbs", "librdmacm"), ...crypto];
execFileSync("cc", [...flags, "-shared", "-fPIC",
  "-I", headers, ...["engine.c", "addon.c", "path.c"].map(file => root + "native/peer-link/" + file),
  ...libraries, "-o", artifact], { stdio: "inherit" });
if (frameTest) {
  execFileSync("cc", [...flags, root + "test/fixtures/peer-link-frames.c", ...libraries, "-o", frameTest], { stdio: "inherit" });
}
if (process.env.PEER_LINK_BUILD_GUEST === "1") {
  execFileSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-static",
    root + "experiments/peer-link/guest-read.c", "-o", resolve(dirname(artifact), "guest-read")], { stdio: "inherit" });
}
console.log(artifact);
