import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { needsFederationBuild } from "./built-checkout.mjs";
import { remoteTypesDirectory, syncRemoteTypes } from "../scripts/sync-remote-types.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the Rstest project resolves the remote's own declarations", { skip: needsFederationBuild }, async () => {
  // Remove them first, so this proves the sync produces them rather than finding an earlier run's.
  await rm(remoteTypesDirectory, { recursive: true, force: true });
  assert.equal(await syncRemoteTypes(), remoteTypesDirectory);

  const machine = await readFile(join(remoteTypesDirectory, "machine.d.ts"), "utf8");
  assert.match(machine, /export \* from /, "the declaration points at the remote's compiled types");
  const project = JSON.parse(await readFile(join(root, "test/rstest/tsconfig.json"), "utf8").then(text =>
    text.replaceAll(/^\s*\/\/.*$/gm, "")));
  assert.deepEqual(project.compilerOptions.paths, { "unkernel_remote/*": ["./@mf-types/unkernel_remote/*"] });

  // The consumer file in the Rstest project imports through that mapping, so TypeScript must accept it as it stands.
  const tsc = fileURLToPath(new URL("bin/tsc", import.meta.resolve("typescript/package.json")));
  execFileSync(process.execPath, [tsc, "-p", join(root, "test/rstest/tsconfig.json"), "--noEmit"], { stdio: "inherit" });
});

test("the sync refuses a build whose remote published no declarations", async t => {
  const directory = fileURLToPath(new URL("fixtures/remote-types-empty/", import.meta.url));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(directory, "node"), { recursive: true });
  await writeFile(join(directory, "node/mf-manifest.json"), JSON.stringify({ metaData: { types: { zip: "", api: "" } } }));
  await assert.rejects(syncRemoteTypes(directory), /published no declarations/);
});

test("the sync reads from an origin that already serves the remote", { skip: needsFederationBuild }, async t => {
  // An app or a provider's asset server already serving the remote needs no second server here.
  const { serve } = await import("@fabric/provider/serve");
  const { federationDirectory } = await import("../scripts/federation-inputs.mjs");
  const served = await serve(federationDirectory);
  t.after(() => served.close());
  await rm(remoteTypesDirectory, { recursive: true, force: true });
  assert.equal(await syncRemoteTypes(undefined, { origin: served.origin }), remoteTypesDirectory);
  assert.match(await readFile(join(remoteTypesDirectory, "span.d.ts"), "utf8"), /export \* from /);
  await assert.rejects(syncRemoteTypes(undefined, { origin: `${served.origin}/missing/` }), /answered 404|published no declarations/);
});
