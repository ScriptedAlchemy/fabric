// Shared by the native and Wasm guest proofs of the fabric-span agent (native/span).
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSpanProof, spanBuildUnavailable as buildUnavailable } from "../scripts/build-span.mjs";

const root = new URL("../", import.meta.url).pathname;
export const spanBuildUnavailable = buildUnavailable();

/** The proof cases every guest must report as ok. The spawn-caller cases run when a static C build is possible. */
export const spanCases = ["fanout-one", "fanout-two", "drained-stdin", "burst", "exit-status", "signal", "enoent",
  "target", "target-origin", "target-output", "target-unknown", "target-alone", "target-stdin", "target-fd3", "target-found", "target-path",
  "stdin", "stdin-ownership", "stdin-offset", "stdin-kind", "stdin-socket-local", "stdin-socket", "pipeline", "ps", "sigint", "abort", "flood-stdout", "epipe-ignored", "epipe-default", "split-output", "script", "etxtbsy", "stophang", "nested", "netns", "mountns", "target-mountns", "pidns", "pidns-children", "fd3", "spawn-loop"];

const spawnCallerCases = ["caller-posix", "caller-clone", "caller-literal"];
const execCallerCases = ["creds", "bare", "exec-empty", "exec-badflag", "exec-execcheck", "exec-eagain", "exec-e2big", "exec-e2big2", "exec-reuse"];

/**
 * Build fabric-span, its proof build, the proof script and, when the host can link static programs for the guest, the spawn and exec callers
 * into a fresh directory the guest mounts. Returns the directory and the arguments for /bin/sh in the guest.
 */
export function prepareSpanProof(guestDir, arch = "arm64") {
  const dir = mkdtempSync(join(tmpdir(), "fabric-span-proof-"));
  const dist = join(dir, "dist");
  execFileSync(process.execPath, [join(root, "scripts/build-span.mjs"), dist], { stdio: "inherit" });
  copyFileSync(join(dist, `span/linux-${arch}/fabric-span`), join(dir, "fabric-span"));
  buildSpanProof(dir, arch);
  copyFileSync(join(root, "native/span/test/guest-proof.sh"), join(dir, "guest-proof.sh"));
  mkdirSync(join(dir, "proof"));
  const linkStatic = (name, extra = []) => process.platform === "linux" && process.arch === (arch === "amd64" ? "x64" : arch) &&
    spawnSync("cc", ["-static", "-O2", ...extra, "-o", join(dir, name), join(root, `native/span/test/${name}.c`)], { stdio: "inherit" }).status === 0;
  const caller = linkStatic("spawn-caller", ["-pthread"]);
  const exec = caller && linkStatic("exec-caller");
  const args = [`${guestDir}/guest-proof.sh`, `${guestDir}/fabric-span`, `${guestDir}/span-proof`, `${guestDir}/proof`,
    ...(caller ? [`${guestDir}/spawn-caller`] : []), ...(exec ? [`${guestDir}/exec-caller`] : [])];
  return { dir, args, cases: [...spanCases, ...(caller ? spawnCallerCases : []), ...(exec ? execCallerCases : [])] };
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
