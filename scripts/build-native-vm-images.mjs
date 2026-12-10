// Build this host's native VM images from the checkout's sources, so the gate never tests an image older than them.
// Without a reachable Docker daemon the images stay as they are and the tests' own source check decides.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./build-native-vm-image.sh", import.meta.url));
const variants = { arm64: ["arm64", "arm64-64k"], x64: ["x86_64"] }[process.arch] ?? [];

if (spawnSync("docker", ["version"], { stdio: "ignore" }).status !== 0) {
  console.log("native VM images not rebuilt: needs Docker");
} else {
  for (const variant of variants) {
    const { status } = spawnSync("bash", [script, variant], { stdio: "inherit" });
    if (status !== 0) process.exit(status ?? 1);
  }
}
