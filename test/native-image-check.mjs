import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeImageDirectory } from "../packages/guest/src/native-image.ts";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const recipe = join(checkout, "native/vm-image");

export function readCurrentNativeImage(directory = nativeImageDirectory(checkout), source = recipe) {
  const path = join(directory, "manifest.json");
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const rebuild = (detail, variant = process.arch === "x64" ? "x86_64" : "arm64") => new Error(
    `Stale native VM image at ${directory}: ${detail}. Run scripts/build-native-vm-image.sh ${variant} to rebuild it.`);
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw rebuild("cannot read manifest.json");
  }
  const arch = manifest?.architecture;
  if (arch !== "arm64" && arch !== "amd64") throw rebuild("manifest.json has no supported architecture");
  const variant = arch === "amd64" ? "x86_64" : manifest.pageSize === 65536 ? "arm64-64k" : "arm64";
  const agentSources = Object.keys(manifest.sources ?? {}).filter(file => file.startsWith("agent/") && normalize(file) === file);
  const patchSources = Object.keys(manifest.sources ?? {}).filter(file => /^patches\/[^/]+\.patch$/.test(file));
  const files = new Set([
    "agent/main.go", "agent/go.mod", ...agentSources,
    ...globSync("agent/**/*", { cwd: source }).filter(file => statSync(join(source, file)).isFile()).sort(),
    "archive.go", "kernel.config", `kernel.${arch}.config`, ...patchSources,
    ...globSync("patches/*.patch", { cwd: source }).sort(),
    ...(variant === "arm64-64k" ? ["kernel.arm64-64k.config"] : []),
  ]);
  for (const file of files) {
    const input = join(source, file);
    if (!existsSync(input)) throw rebuild(`${file} was removed`, variant);
    const digest = createHash("sha256").update(readFileSync(input)).digest("hex");
    if (manifest.sources?.[file] !== digest) {
      const detail = manifest.sources?.[file] ? `${file} changed` : `the manifest has no hash for ${file}`;
      throw rebuild(detail, variant);
    }
  }
  return manifest;
}
