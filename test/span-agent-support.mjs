// Shared by the native and Wasm guest proofs of the fabric-span agent (native/span).
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spanBuildUnavailable as buildUnavailable } from "../scripts/build-span.mjs";

const root = new URL("../", import.meta.url).pathname;
export const spanBuildUnavailable = buildUnavailable();

/** The proof cases every guest must report as ok. The spawn-caller cases run when a static C build is possible. */
export const spanCases = ["fanout-one", "fanout-two", "burst", "exit-status", "signal", "enoent", "stdin", "pipeline", "ps", "sigint", "spawn-loop"];

/**
 * Build fabric-span, the proof script and, when the host can link a static ARM64 program, the spawn caller
 * into a fresh directory the guest mounts. Returns the directory and the arguments for /bin/sh in the guest.
 */
export function prepareSpanProof(guestDir) {
  const dir = mkdtempSync(join(tmpdir(), "fabric-span-proof-"));
  const dist = join(dir, "dist");
  execFileSync(process.execPath, [join(root, "scripts/build-span.mjs"), dist], { stdio: "inherit" });
  copyFileSync(join(dist, "span/linux-arm64/fabric-span"), join(dir, "fabric-span"));
  copyFileSync(join(root, "native/span/test/guest-proof.sh"), join(dir, "guest-proof.sh"));
  mkdirSync(join(dir, "proof"));
  const caller = process.platform === "linux" && process.arch === "arm64" && spawnSync("cc", ["-static", "-O2", "-pthread",
    "-o", join(dir, "spawn-caller"), join(root, "native/span/test/spawn-caller.c")], { stdio: "inherit" }).status === 0;
  const args = [`${guestDir}/guest-proof.sh`, `${guestDir}/fabric-span`, `${guestDir}/proof`, ...(caller ? [`${guestDir}/spawn-caller`] : [])];
  return { dir, args, cases: caller ? [...spanCases, "caller-posix", "caller-clone", "caller-literal"] : spanCases };
}

/** The proof's per-case lines, keyed by case name, and its failure count. */
export function spanResults(stdout) {
  const results = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^(not ok|ok) (\S+)(.*)$/.exec(line);
    if (match) results.set(match[2], { ok: match[1] === "ok", line });
  }
  const failures = /^proof failures=(\d+)$/m.exec(stdout)?.[1];
  return { results, failures: failures === undefined ? undefined : Number(failures) };
}
