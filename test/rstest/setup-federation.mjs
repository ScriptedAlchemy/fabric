import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { serve } from "@fabric/provider/serve";

const exec = promisify(execFile);

export default async function setup() {
  const directory = __FABRIC_RSTEST_DIRECTORY__;
  if (process.env.FABRIC_RSTEST_DIRECTORY === directory) return;
  const kernel = resolve(process.env.UNKERNEL_KERNEL_FILE ?? "build/unkernel.wasm");
  if (!existsSync(kernel)) return;
  await mkdir(directory);
  let hosting;
  const close = async () => {
    try {
      await hosting?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    const started = performance.now();
    await exec("npm", ["run", "build:federation"], {
      env: { ...process.env, UNKERNEL_BUILD_DIR: directory, UNKERNEL_REMOTE_NAME: "unkernel_remote" },
    });
    const built = performance.now();
    await exec(process.execPath, ["scripts/build-native.mjs", directory]);
    console.log(`Built the federation remote in ${((built - started) / 1000).toFixed(2)} s and native helpers in ${((performance.now() - built) / 1000).toFixed(2)} s`);
    hosting = await serve(directory);
    process.env.FABRIC_RSTEST_DIRECTORY = directory;
    process.env.FABRIC_RSTEST_ORIGIN = hosting.origin;
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
