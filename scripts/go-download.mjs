import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

// Download the Go modules, and any Go toolchain, that later Go commands in these directories need.
//   node scripts/go-download.mjs DIRECTORY...
// Go never retries a download. GOPROXY's `direct` fallback covers only a missing module, not a stalled connection.

const download = (cwd, { go = process.env.GO ?? "go", env }) => {
  const { error, status, signal } = spawnSync(go, ["mod", "download"],
    { cwd, stdio: "inherit", env: { ...process.env, GOFLAGS: "", GOWORK: "off", ...env } });
  if (error) throw error;
  return status === 0 ? undefined : `go mod download ${signal ? `died on ${signal}` : `exited with ${status}`}`;
};

/** `run` returns why it failed, or nothing. Modules that arrived stay in Go's cache, so each attempt fetches only the rest. */
export async function downloadGoModules(directories, { attempts = 5, run = download, pause = setTimeout, ...options } = {}) {
  for (const directory of directories) {
    for (let attempt = 1; ; attempt++) {
      const failure = run(resolve(directory), options);
      if (!failure) break;
      if (attempt === attempts) throw new Error(`${directory}: ${failure} in ${attempts} attempts.`);
      const seconds = 2 ** attempt;
      console.error(`${directory}: ${failure}. Trying again in ${seconds} s.`);
      await pause(seconds * 1000);
    }
  }
}

if (import.meta.main) {
  const directories = process.argv.slice(2);
  if (!directories.length) throw new Error("Usage: go-download.mjs DIRECTORY...");
  await downloadGoModules(directories);
}
