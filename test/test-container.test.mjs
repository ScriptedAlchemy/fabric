import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { containerImage, containerPlan, containerTools } from "../scripts/test-container.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the container runner isolates the host and pins its image", () => {
  const plan = containerPlan([], { uid: 501, gid: 20 });
  const index = plan.indexOf(containerImage);
  assert.ok(index > 0, "the plan names the pinned image");
  assert.match(containerImage, /@sha256:[0-9a-f]{64}$/, "the image is pinned by digest, like the native VM recipe's");

  const options = plan.slice(0, index);
  // A test that signals a process group must not be able to reach the host's processes or its network.
  assert.deepEqual(options.filter((_, at) => options[at - 1] === "--network"), ["none"]);
  assert.ok(options.includes("--rm") && options.includes("--init"));
  assert.deepEqual(options.filter((_, at) => options[at - 1] === "--user"), ["501:20"]);
  assert.deepEqual(options.filter((_, at) => options[at - 1] === "--pids-limit"), ["4096"]);

  // The checkout is the only host path the container sees, and no device unless a caller asks for one.
  assert.deepEqual(options.filter((_, at) => options[at - 1] === "--volume"), [`${root}:/work`]);
  assert.ok(!options.includes("--device"), "no device is passed by default");
  assert.ok(!options.includes("--privileged") && !options.includes("--pid"), "the container keeps its own namespaces");
  assert.deepEqual(containerPlan([], { kvm: true }).filter((_, at, all) => all[at - 1] === "--device"), ["/dev/kvm"]);
});

test("the container runner forwards selectors to the Node project and refuses the others", () => {
  const command = containerPlan(["packages/provider/test/workspace-termination.test.ts", "--kvm"]).at(-1);
  assert.match(command, /node scripts\/test\.mjs --project node 'packages\/provider\/test\/workspace-termination\.test\.ts'/);
  assert.ok(!command.includes("--kvm"), "the device flag is not a test selector");
  assert.match(containerPlan(["test/sp'oof.test.mjs"]).at(-1), /'test\/sp'\\''oof\.test\.mjs'/);
  for (const argument of ["--project", "--project=browser"]) {
    assert.throws(() => containerPlan([argument, "browser"]), /runs the Node project/);
  }
  // The Node project needs these beyond Node itself. The run checks for them, because a container with no network
  // cannot install anything and a missing tool would otherwise show up as a test that quietly skips.
  const suite = readFileSync(new URL("./span-shim.test.mjs", import.meta.url), "utf8");
  assert.ok(suite.includes("python3") && suite.includes("process.env.CC"), "the Span shim suite needs python3 and a compiler");
  assert.deepEqual(containerTools, ["git", "python3", "cc"]);
  const script = containerPlan([]).at(-1);
  assert.ok(!/apt-get|apk add|install/.test(script), "the run installs nothing inside the container");
  for (const tool of containerTools) assert.ok(script.includes(tool), `the run checks for ${tool}`);
  assert.match(script, /command -v "\$tool" >\/dev\/null \|\| \{ echo "the container image has no \$tool" >&2; exit 1; \}/);
});
