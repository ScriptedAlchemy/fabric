import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Fill npm's cache with the packages `npm ci` installs on this Linux platform, without running their scripts.
//   node npm-cache.mjs PACKAGE_LOCK
// Or write a project that `npm ci` installs one locked package from, with the same digests.
//   node npm-cache.mjs PACKAGE_LOCK DIRECTORY PACKAGE
// `npm ci` finds them by the lockfile's digests, so a package that differs from the lock is downloaded, never used.

const allows = (list, value) => !list || (list.some(entry => !entry.startsWith("!")) ? list.includes(value) : !list.includes(`!${value}`));

export function lockedPackages(lock, { os = "linux", cpu = process.arch, libc = "glibc" } = {}) {
  return [...new Set(Object.values(lock.packages)
    .filter(entry => entry.resolved?.startsWith("https://") && allows(entry.os, os) && allows(entry.cpu, cpu) && allows(entry.libc, libc))
    .map(entry => entry.resolved))];
}

/** The lockfile of a project that depends on `name` alone. */
export function lockOf(lock, name) {
  const packages = {};
  const add = name => {
    const key = `node_modules/${name}`;
    if (packages[key]) return;
    if (!lock.packages[key]?.integrity) throw new Error(`package-lock.json has no digest for ${name}.`);
    packages[key] = lock.packages[key];
    Object.keys(packages[key].dependencies ?? {}).forEach(add);
  };
  add(name);
  const root = { name: "locked", version: "1.0.0", dependencies: { [name]: packages[`node_modules/${name}`].version } };
  return { ...root, lockfileVersion: lock.lockfileVersion, requires: true, packages: { "": root, ...packages } };
}

if (import.meta.main) {
  const [file, directory, name] = process.argv.slice(2);
  const lock = JSON.parse(readFileSync(file, "utf8"));
  if (directory) {
    const locked = lockOf(lock, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "package.json"), JSON.stringify(locked.packages[""]));
    writeFileSync(join(directory, "package-lock.json"), JSON.stringify(locked));
  } else {
    const packages = lockedPackages(lock);
    execFileSync("npm", ["cache", "add", ...packages], { stdio: "inherit" });
    console.log(`Cached ${packages.length} packages.`);
  }
}
