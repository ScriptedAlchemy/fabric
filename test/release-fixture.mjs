// Builds and seals one real Module Federation release for the release tests.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { RELEASE_NAME_PLACEHOLDER } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";

const root = join(import.meta.dirname, "..");
const rsbuild = join(root, "node_modules/@rsbuild/core/bin/rsbuild.js");
const remoteConfig = join(root, "demos/consumer/release/rsbuild.remote.mjs");

export const publisher = `SHA256:${createHash("sha256").update("fabric-release-publisher").digest("hex")}`;

// lazy adds `./lazy`, which loads a second chunk on first call and uses a shared module.
export async function buildRelease(out, { label = "L", snapshots = false, lazy = false, noShared = false, contracts = [1] } = {}) {
  await promisify(execFile)(process.execPath, [rsbuild, "build", "-c", remoteConfig], {
    cwd: root,
    env: {
      ...process.env,
      FABRIC_REMOTE_NAME: RELEASE_NAME_PLACEHOLDER,
      FABRIC_RELEASE_OUT: out,
      FABRIC_RELEASE_LABEL: label,
      FABRIC_EXPOSE_SNAPSHOTS: snapshots ? "1" : "0",
      FABRIC_EXPOSE_LAZY: lazy ? "1" : "0",
      FABRIC_RELEASE_NO_SHARED: noShared ? "1" : "0",
    },
  });
  const marker = Buffer.from(`fabric-marker-${label}\n`);
  await writeFile(join(out, "marker.bin"), marker);
  return reseal(out, label, contracts);
}

// Seals a built release again. A different label gives the same code a new digest.
export function reseal(directory, label, contracts = [1]) {
  return sealRelease(directory, {
    publisher,
    capabilities: { "fabric.run": { expose: "./run", contracts } },
    kernels: [createHash("sha256").update(`fabric-marker-${label}\n`).digest("hex")],
  });
}
