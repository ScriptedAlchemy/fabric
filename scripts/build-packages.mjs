import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { root, selectedPackages } from "./package-scope.mjs";

/** Select the same workspace closure that pack.mjs will install. Other options go to Rslib. */
export function buildArguments(argv = []) {
  const options = [];
  let requested;
  for (let index = 0; index < argv.length; index++) {
    const option = argv[index];
    if (option === "--packages" || option.startsWith("--packages=")) {
      if (requested) throw new TypeError("Pass --packages only once");
      const value = option === "--packages" ? argv[++index] : option.slice("--packages=".length);
      if (!value || value.startsWith("-")) throw new TypeError("--packages requires comma-separated workspace names");
      requested = value.split(",");
    } else {
      options.push(option);
    }
  }
  if (!requested) return ["build", ...options];
  if (options.some(option => option === "--lib" || option.startsWith("--lib="))) {
    throw new TypeError("Use --packages or --lib, not both");
  }
  const libraries = selectedPackages(requested);
  if (libraries.includes("guest")) libraries.push("guest-vendor");
  if (libraries.includes("cli")) libraries.push("command", "session-host");
  return ["build", ...libraries.flatMap(name => ["--lib", name]), ...options];
}

if (import.meta.main) {
  const args = buildArguments(process.argv.slice(2));
  const { status, signal, error } = spawnSync(process.execPath,
    [join(root, "node_modules/@rslib/core/bin/rslib.js"), ...args], { cwd: root, stdio: "inherit" });
  if (error) throw error;
  if (signal) console.error(`Package build exited on ${signal}`);
  process.exitCode = status ?? 1;
}
