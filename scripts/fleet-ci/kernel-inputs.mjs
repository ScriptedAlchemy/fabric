import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

// Lookup and restore must agree even when the macOS job produces no outputs.
const tree = execFileSync("git", [
  "ls-tree", "-r", "HEAD", "--", "third_party/unkernel", "scripts/build-kernel.sh",
  "scripts/build-kernel-common.sh", "scripts/extract-userland.mjs", "scripts/replace-kwbox.mjs", "package-lock.json",
]);
const digest = createHash("sha256").update(tree).digest("hex");
const seed = digest === readFileSync(".github/kernel/inputs", "utf8").trim();
appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\nseed=${seed}\n`);
