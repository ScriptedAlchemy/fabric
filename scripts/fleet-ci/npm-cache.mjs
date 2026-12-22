import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Fill npm's cache with the packages `npm ci` installs on this Linux platform, without running their scripts.
//   node npm-cache.mjs PACKAGE_LOCK
// `npm ci` finds them by the lockfile's digests, so a package that differs from the lock is downloaded, never used.

const allows = (list, value) => !list || (list.some(entry => !entry.startsWith("!")) ? list.includes(value) : !list.includes(`!${value}`));

export function lockedPackages(lock, { os = "linux", cpu = process.arch, libc = "glibc" } = {}) {
  return [...new Set(Object.values(lock.packages)
    .filter(entry => entry.resolved?.startsWith("https://") && allows(entry.os, os) && allows(entry.cpu, cpu) && allows(entry.libc, libc))
    .map(entry => entry.resolved))];
}

if (import.meta.main) {
  const packages = lockedPackages(JSON.parse(readFileSync(process.argv[2], "utf8")));
  execFileSync("npm", ["cache", "add", ...packages], { stdio: "inherit" });
  console.log(`Cached ${packages.length} packages.`);
}
