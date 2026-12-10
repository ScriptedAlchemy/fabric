import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

export function checkInstalledDependencies(root = checkout) {
  const { packages } = readJson(join(root, "package-lock.json"));
  const problems = [];
  for (const [path, entry] of Object.entries(packages)) {
    if (!/(?:^|\/)node_modules\//.test(path)) continue;
    const expected = entry.link ? packages[entry.resolved]?.version : entry.version;
    const directory = join(root, path);
    try {
      const { version } = readJson(join(directory, "package.json"));
      if (version !== expected) problems.push(`${path}: expected ${expected}, installed ${version ?? "no version"}`);
      else if (entry.link && realpathSync(directory) !== realpathSync(join(root, entry.resolved))) {
        problems.push(`${path}: expected a link to ${entry.resolved}`);
      }
    } catch (error) {
      if (error.code === "ENOENT") {
        if (!entry.optional || existsSync(directory)) problems.push(`${path}: expected ${expected}, missing`);
      } else if (error instanceof SyntaxError) {
        problems.push(`${path}: invalid package.json`);
      } else {
        throw error;
      }
    }
  }
  if (problems.length) {
    throw new Error(`Installed dependencies differ from package-lock.json. Run npm ci.\n${problems.join("\n")}`);
  }
}

if (import.meta.main) checkInstalledDependencies();
