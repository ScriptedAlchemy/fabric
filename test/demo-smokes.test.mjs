import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { gateSkips } from "../scripts/gate.mjs";

const demos = new URL("../demos/", import.meta.url);
const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const archiveSmoke = "demos/services/smoke.mjs";

test("test:demos runs all demo smokes that need only the build", () => {
  const smokes = readdirSync(demos, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap(({ name }) => ["smoke.mjs", "smoke.test.mjs"]
      .filter(file => existsSync(new URL(`${name}/${file}`, demos)))
      .map(file => `demos/${name}/${file}`))
    .filter(smoke => smoke !== archiveSmoke)
    .sort();
  assert.ok(smokes.length >= 6);
  const commands = (scripts["test:demos"] ?? "").replace(/\bnpm run ([\w:-]+)/g, (_, name) => scripts[name] ?? "");
  assert.deepEqual([...commands.matchAll(/\bdemos\/[^\s]+\/smoke(?:\.test)?\.mjs\b/g)].map(([file]) => file).sort(), smokes);
  assert.match(scripts["test:services"], /demos\/services\/smoke\.mjs/);
  assert.equal(scripts.gate, "node scripts/gate.mjs");
  const gate = readFileSync(new URL("../scripts/gate.mjs", import.meta.url), "utf8");
  assert.match(gate, /\[npm, "run", "test:demos"\]/, "the gate uses the full demo command");
});

test("npm test rebuilds what its tests run before it runs them", () => {
  // Three times on 2026-12-08 a test ran a build older than its source: a CLI bundle that still required a deleted
  // header, a packed package missing a new module, and the macOS VM helper after its source had changed.
  const pretest = (scripts.pretest ?? "").replace(/\bnpm run ([\w:-]+)/g, (_, name) => scripts[name] ?? "");
  assert.match(pretest, /\brslib build\b(?! --lib)/, "pretest builds every package and the CLI bundle");
  assert.match(pretest, /npm rebuild --workspace @fabric\/cli/, "pretest links the CLI bin");
  assert.match(pretest, /scripts\/build-native\.mjs --when-built/, "pretest rebuilds native helpers when the checkout has a federation build");
});


test("the gate distinguishes named capability skips from incomplete checks", () => {
  const output = [
    "﹣ one # hypervisor is vz",
    "  ﹣ two # needs KVM",
    "﹣ three # needs RDMA",
    "﹣ four # needs Chromium",
    "﹣ five # the checkout is not built",
    "﹣ six (0ms)",
  ].join("\n");
  assert.deepEqual(gateSkips(output), [
    { reason: "hypervisor is vz", allowed: true },
    { reason: "needs KVM", allowed: true },
    { reason: "needs RDMA", allowed: true },
    { reason: "needs Chromium", allowed: true },
    { reason: "the checkout is not built", allowed: false },
    { reason: "unspecified", allowed: false },
  ]);
});
