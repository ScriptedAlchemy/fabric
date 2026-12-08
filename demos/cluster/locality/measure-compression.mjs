import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { withPair } from "./pair-driver.mjs";

const kernelPath = process.argv[2];
const receipt = await withPair({ self: import.meta.url, kernelPath }, async ({ sh, measure, report }) => {
  for (const file of ["fabric-map", "map-control"]) {
    await sh(`cat >/tmp/${file} && chmod +x /tmp/${file}`, new Uint8Array(await readFile(new URL(file, import.meta.url))));
  }
  const items = Array.from({ length: 8 }, (_, i) => i);
  const sizes = [];
  const expected = createHash("sha256");
  for (const i of items) {
    const input = Buffer.alloc((1 + i % 4) * 128 * 1024);
    let state = i + 1;
    for (let k = 0; k < input.length; k++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      input[k] = k % 3 ? state >>> 24 : 65;
    }
    const hash = createHash("sha256").update(input).digest("hex");
    expected.update(`${i} ${hash}\n`);
    sizes.push(input.length);
    await sh(`cat > /tmp/input${i}`, input);
  }
  const digest = expected.digest("hex");
  await sh("cat >/tmp/job && chmod +x /tmp/job", `#!/bin/sh
set -eu
gzip -c "/tmp/input$1" > "/tmp/z$1"
gunzip -c "/tmp/z$1" > "/tmp/decoded$1"
set -- "$1" "$(sha256sum "/tmp/decoded$1")"
echo "$1 \${2%% *}" > "/tmp/hash$1"`);
  const runs = [];
  const order = ["map-control", "fabric-map", "fabric-map", "map-control"];
  if (process.env.HOME_FIRST === "1") order.push(order.shift(), order.shift());
  for (const arm of order) {
    const run = await measure(arm, `rm -f /tmp/hash* /tmp/z* /tmp/decoded*
/tmp/${arm} /tmp/job ::: ${items.join(" ")}
cat /tmp/hash* | sort -n | sha256sum | cut -d' ' -f1`, { work: "eight gzip round trips" });
    assert.equal(run.digest, digest);
    runs.push(run);
  }
  return { ...report(), sizes, digest, runs };
});
console.log(JSON.stringify(receipt, null, 2));
