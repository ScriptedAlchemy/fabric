import "./private-home.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { publishedNames } from "../scripts/package-scope.mjs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const repository = "ScriptedAlchemy/fabric";

test("global and project installs use the same full portable preview URL with scripts disabled", () => {
  const url = `https://pkg.pr.new/${repository}/@fabric/cli@1b7e5cf2c27a5f4cd385329b937b2841bd7f86fa`;
  const global = `npm install -g --ignore-scripts "${url}"`;
  const local = `npm install --ignore-scripts "${url}"`;
  for (const [file, expected] of Object.entries({
    "README.md": [global, local],
    "docs/setup.md": [global],
    "docs/reference.md": [local],
  })) {
    const commands = read(file).split("\n").filter(line => line.startsWith("npm install ") && line.includes("@fabric/cli"));
    assert.deepEqual(commands, expected, file);
  }
});

test("managed setup selects the platform without a build flag or a wildcard install", () => {
  const setup = read("docs/setup.md");
  assert.match(setup, /^sh packages\/cli\/install\.sh --preview "\$COMMIT"$/m);
  assert.ok(setup.includes('fabric update --preview "$COMMIT"'));
  assert.ok(read("packages/cli/install.sh").includes("repository=" + repository));
  for (const file of ["README.md", "docs/setup.md", "docs/reference.md", "docs/operators/README.md", "docs/operators/local-guests.md", "docs/operators/providers.md", "RELEASING.md"]) {
    const doc = read(file);
    assert.doesNotMatch(doc, /--native\b/, file);
    assert.doesNotMatch(doc, /npm install .*release\/\*\.tgz/, file);
  }
});

test("the signed preview verification command fetches every published tarball", () => {
  const release = read("RELEASING.md").replaceAll("\\\n", " ");
  const names = release.match(/^for name in (.+); do$/m)?.[1].split(/\s+/);
  assert.deepEqual(names?.map(name => "@fabric/" + name).sort(), [...publishedNames].sort());
  assert.ok(release.includes(`"https://pkg.pr.new/${repository}/@fabric/$name@$COMMIT"`));
});
