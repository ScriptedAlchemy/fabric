import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { withPair } from "./pair-driver.mjs";

// Run from the historical shared stage. Both machines must see these files.
const kernelPath = process.argv[2];
const result = await withPair({ self: import.meta.url, kernelPath }, async ({ cpus, masks, sh, measure, report }) => {
  const jobs = 16;
  const iterations = 300000;
  const hash = createHash("sha256");
  for (let job = 0; job < jobs; job++) {
    let sum = 0;
    for (let i = 0; i < iterations; i++) sum += (i * (job + 1)) % 97;
    hash.update(`${job} ${sum}\n`);
  }
  const expected = hash.digest("hex");
  await sh("cat >/tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile("pin")));
  await sh("cat >/tmp/shards && chmod +x /tmp/shards", new Uint8Array(await readFile(new URL("run-shards.sh", import.meta.url))));
  await sh("cat >/tmp/work && chmod +x /tmp/work", `#!/bin/sh
exec awk -v lane="$1" -v lanes="$2" 'BEGIN {
  for (j = lane; j < ${jobs}; j += lanes) {
    sum = 0
    for (i = 0; i < ${iterations}; i++) sum += (i * (j + 1)) % 97
    print j, sum
  }
}' >"/tmp/lane.$1"`);
  const phases = { free: "-", primary: masks.primary };
  const runs = [];
  for (const arm of ["primary", "free", "home", "home", "free", "primary"]) {
    const lanes = Array.from({ length: cpus }, (_, i) => phases[arm] ?? (i % 2 ? masks.secondary : masks.primary));
    const run = await measure(arm, `rm -f /tmp/lane.*
PIN=/tmp/pin /tmp/shards '${lanes.join(" ")}' /tmp/work || exit 1
cat /tmp/lane.* | sort -n | sha256sum | cut -d' ' -f1`, { work: "integer shards" });
    if (run.digest !== expected) throw new Error(`${arm}: invalid output ${run.digest}, expected ${expected}`);
    runs.push(run);
  }
  return { ...report(), jobs, iterations, expected, runs };
});
console.log(JSON.stringify(result, null, 2));
