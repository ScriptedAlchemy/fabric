import { execFile } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { serve } from "@fabric/provider/serve";
import { buildConfiguration } from "../../scripts/federation-inputs.mjs";

const exec = promisify(execFile);

export default async function setup() {
  const directory = __FABRIC_RSTEST_DIRECTORY__;
  if (process.env.FABRIC_RSTEST_DIRECTORY === directory) return;
  if (!existsSync((await buildConfiguration()).kernelFile)) return;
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
    const files = await readdir(directory, { recursive: true });
    await writeFile(join(directory, "addons-before-native.json"), JSON.stringify(files.filter(file => file.endsWith(".node"))));
    await exec(process.execPath, ["scripts/build-native.mjs", directory]);
    console.log(`Built the federation remote in ${((built - started) / 1000).toFixed(2)} s and native helpers in ${((performance.now() - built) / 1000).toFixed(2)} s`);
    const requests = join(directory, "requests");
    await writeFile(requests, "");
    hosting = await serve(directory, { onAsset: path => appendFileSync(requests, path + "\n") });
    const kernel = new WebAssembly.Module(await readFile(join(directory, "node/unkernel.wasm")));
    const [limit] = WebAssembly.Module.customSections(kernel, "unkernel.smp-cpus");
    process.env.FABRIC_RSTEST_CPUS = String(new DataView(limit).getUint32(0, true));
    process.env.FABRIC_RSTEST_SMP_ASSET = WebAssembly.Module.customSections(kernel, "unkernel.kernel.smp.kwpatch").length
      ? "unkernel-smp.wasm.gz" : "unkernel.wasm";
    process.env.FABRIC_RSTEST_DIRECTORY = directory;
    process.env.FABRIC_RSTEST_ORIGIN = hosting.origin;
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
