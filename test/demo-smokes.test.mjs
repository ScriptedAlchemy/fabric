import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";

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
});
