import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostKey } from "@fabric/guest/native";

test("the optional peer addon falls back only when an RDMA library is missing", { skip: process.platform !== "linux" && "needs Linux" }, async t => {
  const build = await mkdtemp(join(tmpdir(), "fabric-peer-load-"));
  t.after(() => rm(build, { recursive: true, force: true }));
  t.mock.property(process, "env", { ...process.env, UNKERNEL_BUILD_DIR: build });
  const { nativePeer } = await import("../src/peer.ts");
  const target = hostKey();
  const file = "fabric-peer-link.node";
  const bytes = "fixture addon";
  const digest = createHash("sha256").update(bytes).digest("hex");
  const directory = join(build, "node/native", target);
  await mkdir(directory, { recursive: true });
  const manifest = sha256 => writeFile(join(directory, "../manifest.json"), JSON.stringify({
    [target]: { "fabric-peer-link": { file, sha256 } },
  }));
  await writeFile(join(directory, file), bytes);
  await manifest(digest);
  const load = () => nativePeer(new AbortController().signal);

  const engine = { newLockOwner: () => 1n };
  let failure;
  const dlopen = t.mock.method(process, "dlopen", module => {
    if (failure) throw failure;
    module.exports = engine;
  });
  for (const library of ["libibverbs.so.1", "librdmacm.so.1"]) {
    failure = Object.assign(new Error(library + ": cannot open shared object file: No such file or directory"), { code: "ERR_DLOPEN_FAILED" });
    assert.equal(await load(), undefined);
  }
  for (const message of ["libibverbs.so.1: wrong ELF class: ELFCLASS32", "libcrypto.so.3: cannot open shared object file: No such file or directory"]) {
    failure = Object.assign(new Error(message), { code: "ERR_DLOPEN_FAILED" });
    await assert.rejects(load(), error => error === failure);
  }

  const before = dlopen.mock.callCount();
  await manifest("0".repeat(64));
  await assert.rejects(load(), /fabric-peer-link does not match its manifest digest/);
  assert.equal(dlopen.mock.callCount(), before);
  await manifest(digest);
  failure = undefined;
  assert.equal(await load(), engine);
});
