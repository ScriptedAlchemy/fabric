import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RELEASE_NAME_PLACEHOLDER } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";

const rsbuild = fileURLToPath(new URL("bin/rsbuild.js", import.meta.resolve("@rsbuild/core/package.json")));
export const publisher = `SHA256:${createHash("sha256").update("fabric-application-demo").digest("hex")}`;

export async function buildApplicationRelease(out, label = "first") {
  await promisify(execFile)(process.execPath, [rsbuild, "build", "-c", join(import.meta.dirname, "rsbuild.config.mjs")], {
    cwd: import.meta.dirname,
    env: { ...process.env, FABRIC_APPLICATION_NAME: RELEASE_NAME_PLACEHOLDER, FABRIC_APPLICATION_OUT: out, FABRIC_APPLICATION_LABEL: label },
  });
  return sealRelease(out, {
    publisher,
    capabilities: {
      "demo.counter": { expose: "./counter", contracts: [1] },
      "demo.summary": { expose: "./summary", contracts: [1] },
    },
    kernels: [],
  });
}
