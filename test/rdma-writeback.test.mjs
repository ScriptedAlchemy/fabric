import "./private-home.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { diskBacking } from "@fabric/guest/disk-backing";

const cc = process.env.CC ?? "cc";
const skip = process.platform !== "linux" ? "needs Linux"
  : spawnSync(cc, ["--version"]).status !== 0 ? "needs a C compiler" : false;

test("the RDMA receiver allocates and flushes an empty disk file and refuses memory files", { skip }, async t => {
  let parent = tmpdir();
  if ((await diskBacking(parent)).kind === "memory") {
    parent = "/var/tmp";
    const fallback = await diskBacking(parent).catch(() => null);
    if (!fallback || fallback.kind === "memory") return t.skip("needs a temporary directory outside memory filesystems");
  }
  const cwd = mkdtempSync(join(parent, "fabric-writeback-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = fileURLToPath(new URL("../native/rdma/", import.meta.url));
  const fixture = fileURLToPath(new URL("./fixtures/rdma-writeback.c", import.meta.url));
  const binary = join(cwd, "writeback");
  execFileSync(cc, ["-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-I", source,
    join(source, "writeback.c"), fixture, "-o", binary]);
  execFileSync(binary, { cwd });
});
