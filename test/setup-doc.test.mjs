import "./private-home.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("setup uses the same commit-pinned pkg.pr.new CLI for global and managed installs", () => {
  const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
  const setup = read("docs/setup.md");
  const repository = "ScriptedAlchemy/fabric";
  assert.ok(setup.includes(`npm install -g --ignore-scripts "https://pkg.pr.new/${repository}/@fabric/cli@$COMMIT"`));
  assert.ok(setup.includes('sh packages/cli/install.sh --preview "$COMMIT" --native'));
  assert.ok(setup.includes('fabric update --preview "$COMMIT"'));
  assert.ok(read("packages/cli/install.sh").includes("repository=" + repository));
});
