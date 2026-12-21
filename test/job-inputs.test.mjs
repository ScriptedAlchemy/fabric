import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createFabric } from "@fabric/cli/sdk";
import { mainModule } from "../packages/cli/src/build-dir.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

const execute = promisify(execFile);
const size = ["--cpus", "1", "--memory-mib", "256"];
const native = await checkNative();

// Prints each input's digest, then shows that the guest cannot change what it was given.
const probe = ["sh", "-c", "sha256sum /fabric/inputs/*; { echo changed > /fabric/inputs/prompt; } 2>/dev/null || echo read-only"];

/** A 5 MiB file, far past any argument limit, and a small one whose guest name differs from its own. */
async function inputFiles(directory) {
  const big = randomBytes(5 << 20), prompt = Buffer.from("summarise the attached file\n");
  await writeFile(join(directory, "big.bin"), big);
  await writeFile(join(directory, "prompt.txt"), prompt);
  const record = (name, bytes) => ({ name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  const inputs = [record("big.bin", big), record("prompt", prompt)];
  return {
    flags: ["--input", join(directory, "big.bin"), "--input", "prompt=" + join(directory, "prompt.txt")],
    inputs,
    seen: inputs.map(input => `${input.sha256}  /fabric/inputs/${input.name}\n`).join("") + "read-only\n",
  };
}

test("a fleet guest reads named inputs it could not take as arguments, and its receipt names their digests", {
  skip: unixSocketUnavailable || needsFederationBuild,
}, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  await fleet.join("fleet-2");
  const { flags, inputs, seen } = await inputFiles(fleet.directory);
  const job = async id => JSON.parse((await fleet.run(["inspect", id, "--json"])).stdout);
  const last = async () => JSON.parse((await fleet.run(["ps", "--json"])).stdout)[0];
  const staged = () => readdir(join(fleet.home, "staging", "inputs"));

  const ran = await fleet.run(["run", "--no-project", "--on", "fleet-2", ...size, ...flags, "--", ...probe]);
  assert.equal(ran.stdout, seen);
  for (const { name, bytes, sha256 } of inputs) {
    assert.ok(ran.stderr.includes(`fabric: input /fabric/inputs/${name} · ${bytes} bytes · sha256 ${sha256}\n`), ran.stderr);
  }
  const first = await last();
  assert.equal(first.state, "succeeded");
  assert.deepEqual(first.receipt.inputs, inputs);
  assert.equal(first.receipt.provider.name, "fleet-2");
  assert.deepEqual(first.receipt.mounts.map(mount => [mount.at, mount.mode]), [["/fabric/inputs", "ro"]]);
  await assert.rejects(fleet.run(["unshare", "inputs-" + first.id]), /No export/);
  assert.deepEqual(await staged(), []);

  // Each backend a provider can run mounts the same export.
  for (const [term, kind] of [["wasm", "wasm"], ...(native.available ? [["native", "native-vm"]] : [])]) {
    const pinned = await fleet.run(["run", "--preset", "fleet", "--no-project", "--requires", term, ...size, ...flags, "--", ...probe]);
    assert.equal(pinned.stdout, seen, kind);
    const { receipt } = await last();
    assert.equal(receipt.backend.kind, kind);
    assert.deepEqual(receipt.inputs, inputs);
  }
  if (!native.available) t.diagnostic(`native-vm unavailable: ${native.reason}`);

  // A submitted job has no terminal and no stdin. Its detached owner holds the export until the guest exits.
  const submitted = (await fleet.run(["submit", "--preset", "fleet", "--no-project", ...size, ...flags, "--", ...probe])).stdout.trim();
  await fleet.run(["wait", submitted]);
  assert.equal((await fleet.run(["logs", submitted])).stdout, seen);
  const detached = await job(submitted);
  assert.equal(detached.state, "succeeded");
  assert.deepEqual(detached.receipt.inputs, inputs);
  await assert.rejects(fleet.run(["unshare", "inputs-" + submitted]), /No export/);
  assert.deepEqual(await staged(), []);

  // Inputs sit beside the project copy, which keeps its own mount.
  const project = join(fleet.directory, "project");
  await mkdir(project);
  await writeFile(join(project, "tracked"), "from the project\n");
  const both = await fleet.run(["run", "--project", project, "--on", "fleet-2", ...size, ...flags, "--", "sh", "-c", "cat tracked /fabric/inputs/prompt"]);
  assert.equal(both.stdout, "from the project\nsummarise the attached file\n");
  const copied = await last();
  assert.deepEqual(copied.receipt.mounts.map(mount => [mount.at, mount.mode]), [["/fabric-project", "ro"], ["/fabric/inputs", "ro"]]);
  assert.deepEqual(copied.receipt.inputs, inputs);

  // A plan lists each input where the guest will find it, and records no job.
  const plan = JSON.parse((await fleet.run(["run", "--dry-run", "--json", "--no-project", "--on", "fleet-2", ...flags, "--", "true"])).stdout);
  assert.deepEqual(plan.files.map(file => [file.at, file.mode]), [["/fabric/inputs/big.bin", "ro"], ["/fabric/inputs/prompt", "ro"]]);
  assert.equal((await last()).id, copied.id);

  // A failed command still withdraws the export and removes the staged copy.
  await assert.rejects(fleet.run(["run", "--no-project", "--on", "fleet-2", ...size, ...flags, "--", "sh", "-c", "exit 9"]), { code: 9 });
  await assert.rejects(fleet.run(["unshare", "inputs-" + (await last()).id]), /No export/);
  assert.deepEqual(await staged(), []);
});

test("local guests read named inputs from a read-only mount of private staging", { skip: needsFederationBuild }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const { flags, inputs, seen } = await inputFiles(root);
  const cli = (...args) => execute(process.execPath, [mainModule, ...args], {
    cwd: root, env: { ...process.env, FABRIC_HOME: home }, signal: t.signal, maxBuffer: 32 * 1024 * 1024,
  });
  const last = async () => JSON.parse((await cli("ps", "--json")).stdout)[0];

  const portable = await cli("run", "--preset", "portable", "--no-project", ...size, ...flags, "--", ...probe);
  assert.equal(portable.stdout, seen);
  const wasm = await last();
  assert.equal(wasm.receipt.backend.kind, "wasm");
  assert.deepEqual(wasm.receipt.inputs, inputs);
  assert.deepEqual(await readdir(join(home, "staging", "inputs")), []);

  // The SDK names inputs by guest name and resolves their paths against its project.
  await using fabric = createFabric({ home, project: root });
  const read = await fabric.run("cat", ["/fabric/inputs/prompt"], { project: false, placement: "portable", cpus: 1, memoryMiB: 256, inputs: { prompt: "prompt.txt" } });
  assert.equal(String(read.stdout), "summarise the attached file\n");
  assert.deepEqual((await fabric.inspect(read.id)).receipt.inputs, [inputs[1]]);
  assert.match((await cli("explain", read.id)).stdout, new RegExp(`^Input /fabric/inputs/prompt · ${inputs[1].bytes} bytes · SHA-256 ${inputs[1].sha256}$`, "m"));

  if (!native.available) return t.diagnostic(`native-vm unavailable: ${native.reason}`);
  const local = await cli("run", "--preset", "local", "--no-project", ...size, ...flags, "--", ...probe);
  assert.equal(local.stdout, seen);
  const vm = await last();
  assert.equal(vm.receipt.backend.kind, "native-vm");
  assert.deepEqual(vm.receipt.inputs, inputs);
  assert.deepEqual(await readdir(join(home, "staging", "inputs")), []);
});
