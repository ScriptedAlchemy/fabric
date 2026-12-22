import { appendFileSync } from "node:fs";

/** Only a hosted machine has Docker, which a build without a cached result needs. */
export function kernelRunner({ wasm, images }) {
  if (!wasm || !images.arm64 || !images.largePages) return "ubuntu-26.04-arm";
  return images.x64 ? "fabric-live-arm64" : "ubuntu-26.04";
}

if (import.meta.main) {
  const yes = name => process.env[name] === "true";
  // On main another job builds the images.
  const ready = name => !yes("BUILDS_IMAGES") || yes(name);
  const runner = kernelRunner({ wasm: yes("WASM_READY"),
    images: { arm64: ready("ARM_READY"), largePages: ready("LARGE_PAGES_READY"), x64: ready("X64_READY") } });
  console.log("kernel", runner);
  appendFileSync(process.env.GITHUB_OUTPUT, "kernel=" + runner + "\n");
}
