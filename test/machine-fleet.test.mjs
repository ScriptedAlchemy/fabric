import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { machine, MachineError } from "../packages/cli/src/machine.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

// A guest needs Node, so this takes an image from the local Docker and a native VM. Neither is in CI's runners.
const image = "node:24-alpine";
function imageMissing() {
  try { execFileSync("docker", ["image", "inspect", image], { stdio: "ignore" }); return false; }
  catch { return `needs Docker with ${image}`; }
}
const native = await checkNative();
const skip = unixSocketUnavailable || needsFederationBuild || (native.available ? imageMissing() : native.reason);

test("a module's functions run on a two-provider fleet", { skip, timeout: 600_000 }, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  await fleet.join("fleet-2");
  const home = process.env.FABRIC_HOME;
  process.env.FABRIC_HOME = fleet.home;
  t.after(() => { process.env.FABRIC_HOME = home; });
  const checks = machine("../packages/cli/test/fixtures/machine-functions.ts", import.meta.url,
    { image, cpus: 1, memoryMiB: 512, signal: t.signal });

  const answers = await Promise.all([1, 2, 3].map(id => checks.greet({ id })));
  assert.deepEqual(answers.map(answer => answer.text), ["hello 1", "hello 2", "hello 3"]);
  const steps = [];
  for await (const step of checks.build("release")) steps.push(step.step);
  assert.deepEqual(steps, [0, 1, 2]);
  await assert.rejects(checks.fail("type"), { name: "TypeError", message: "not a pull" });
  await assert.rejects(checks.quit(3), error => error instanceof MachineError && error.outcome === "failed");
  // No call published anything or had a machine connect back to the submitter.
  const jobs = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(jobs.length, 6);
  for (const { id } of jobs) {
    const { receipt } = JSON.parse((await fleet.run(["inspect", id, "--json"])).stdout);
    assert.deepEqual([receipt?.mounts ?? [], receipt?.inputs ?? []], [[], []]);
  }
});
