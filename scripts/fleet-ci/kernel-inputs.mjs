import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

// Lookup and restore must agree even when the routing job produces no outputs.
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const tree = execFileSync("git", [
  "ls-tree", "-r", revision, "--", "third_party/unkernel", "scripts/build-kernel.sh",
  "scripts/build-kernel-common.sh", "scripts/extract-userland.mjs", "scripts/replace-kwbox.mjs",
]);
const lock = JSON.parse(execFileSync("git", ["show", `${revision}:package-lock.json`], { encoding: "utf8" }));
const unkernel = lock?.packages?.["node_modules/unkernel"];
const pin = ["version", "resolved", "integrity"].map(field => {
  const value = unkernel?.[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`package-lock.json must pin node_modules/unkernel with a non-empty ${field}`);
  }
  return value;
});
const digest = createHash("sha256").update(tree).update(JSON.stringify(pin)).digest("hex");
const seed = digest === readFileSync(".github/kernel/inputs", "utf8").trim();
appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\nseed=${seed}\n`);
