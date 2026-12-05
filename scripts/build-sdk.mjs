// Build the checkout's SDK, including the kernel workers and their nested vCPU
// workers, using its own package builder. Federation builds may run concurrently.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "third_party/unkernel");

export function buildSdk(kernelFile) {
  const build = join(root, "build");
  mkdirSync(build, { recursive: true });
  const stage = mkdtempSync(join(build, "sdk-"));
  process.once("exit", () => rmSync(stage, { recursive: true, force: true }));
  for (const name of ["js", "package.json", "build.config.ts", "tsconfig.json"]) {
    cpSync(join(source, name), join(stage, name), { recursive: true, verbatimSymlinks: true });
  }
  const renderer = dirname(require.resolve("unkernel/virgl.mjs"));
  execFileSync(process.execPath, [join(root, "node_modules/obuild/dist/cli.mjs")], {
    cwd: stage,
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, UNKERNEL_BUNDLE: kernelFile, UNKERNEL_GL: renderer, UNKERNEL_VK: join(renderer, "kwvk-naga.wasm") },
  });
  return join(stage, "dist");
}
