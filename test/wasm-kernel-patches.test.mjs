import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const patches = new URL("../third_party/unkernel/kernel/patches/linux/", import.meta.url);

test("the Wasm Linux patch series supplies reproducible kernel author dates", () => {
  const series = readFileSync(new URL("series", patches), "utf8").trim().split(/\r?\n/);
  for (const name of series) {
    const [header] = readFileSync(new URL(name, patches), "utf8").split(/\r?\n\r?\n/, 1);
    const date = /^Date: (.+ [+-]\d{4})$/m.exec(header)?.[1];
    assert.ok(date && Number.isFinite(Date.parse(date)),
      `${name} needs an explicit author date; git am otherwise uses the time the patch was applied`);
  }
});
