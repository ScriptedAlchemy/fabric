import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { createFabric } from "@fabric/cli/sdk";
import { mainModule } from "../../packages/cli/src/build-dir.ts";
import { startLoopbackFleet } from "../../packages/cli/src/loopback-fleet.ts";

const { values } = parseArgs({ options: { wasm: { type: "boolean" } } });
await using directory = await mkdtempDisposable(join(tmpdir(), "fabric-verify-"));
process.env.FABRIC_HOME = directory.path;
await using fleet = await startLoopbackFleet(new AbortController().signal);
const file = fileURLToPath(new URL("./verify.ts", import.meta.url));
const options = ["build", "--json", ...(values.wasm ? ["--wasm"] : []), file];
const { stdout } = await promisify(execFile)(process.execPath, [mainModule, ...options], {
  env: { ...process.env, FABRIC_HOME: join(fleet.directory, "fleet-2") },
});
const release = JSON.parse(stdout);
if (values.wasm) assert.equal(release.compiler, "wasm");
await fleet.join("fleet-2", ["--publish-release", release.directory]);
const { publisher, artifactManifest } = release;
const project = join(directory.path, "consumer");
await mkdir(project);
const artifact = "app.js";
const original = "export const version = 1;\n";
const digest = createHash("sha256").update(original).digest("hex");
const path = join(project, artifact);
await writeFile(path, original);

await using fabric = createFabric({
  home: fleet.home,
  releases: {
    pins: [{ publisher, artifactManifest }],
    beforeDispatch({ resources }) {
      if (resources.cpus > 1) throw new Error("Only one CPU is available for verification.");
    },
  },
});
const [task] = await fabric.tasks();
assert.equal(task.name, "repo.verify");
assert.equal(task.providerName, "fleet-2");
console.log(`${task.providerName} published ${task.name} with ${release.compiler} Rspack`);
console.log((await fleet.run(["call", task.name, "--pin", release.pin, "--dry-run"])).stdout.trim());

for (const expected of ["succeeded", "failed"]) {
  if (expected === "failed") await writeFile(path, original + "// changed after build\n");
  const result = await fabric.call(task.name, { artifact, digest }, { project });
  const job = await fabric.inspect(result.id);
  assert.equal(job.state, expected, result.stderr.toString() || result.diagnostics);
  assert.equal(job.receipt.backend.kind, "wasm");
  assert.match(result.stdout.toString(), expected === "succeeded" ? /app.js: OK/ : /app.js: FAILED/);
  console.log(job.receipt.provider.name, result.stdout.toString().trim());
}
