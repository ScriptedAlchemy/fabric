import "./private-home.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// The agent reads each placement variable from an exec's environment by its "NAME=" prefix.
const agent = readdirSync(new URL("../native/span/", import.meta.url))
  .filter(file => file.endsWith(".go") && !file.endsWith("_test.go"))
  .map(file => read(`native/span/${file}`)).join("\n");
const variables = [...new Set(agent.matchAll(/"(FABRIC_SPAN\w*)=/g).map(match => match[1]))].sort();
const words = ["Zero", "One", "Two", "Three", "Four", "Five", "Six"];

test("the agent reads the placement variables this test expects to find", () => {
  assert.deepEqual(variables, ["FABRIC_SPAN", "FABRIC_SPAN_COST", "FABRIC_SPAN_TARGET"]);
});

test("docs/span.md counts and lists every placement variable the agent reads", () => {
  const doc = read("docs/span.md");
  const stated = doc.match(/^(\w+) environment variables change placement:/m);
  assert.ok(stated, "docs/span.md does not say how many variables change placement");
  assert.equal(words.indexOf(stated[1]), variables.length, `docs/span.md says ${stated[1]}`);
  for (const name of variables) {
    assert.match(doc, new RegExp(`^- \`${name}=`, "m"), `docs/span.md has no bullet for ${name}`);
  }
});

test("AGENTS.md tells an agent to let Span place work and names every placement variable", () => {
  const row = read("AGENTS.md").split("\n").find(line => line.startsWith("| To spread work across machines"));
  assert.ok(row, "AGENTS.md has no Span placement row");
  for (const name of variables) assert.ok(row.includes(`\`${name}=`), `the Span placement row does not name ${name}`);
  for (const needle of ["`fabric span`", "names no machine", "never to balance load", "docs/span.md"]) {
    assert.ok(row.includes(needle), `the Span placement row lacks "${needle}"`);
  }
});
