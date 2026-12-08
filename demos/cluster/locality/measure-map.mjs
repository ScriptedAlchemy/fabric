import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { withPair } from "./pair-driver.mjs";

const kernelPath = process.argv[2];
const receipt = await withPair({ self: import.meta.url, kernelPath }, async ({ sh, measure, masks, report, cpus }) => {
  for (const [name, path] of [["fabric-map", new URL("fabric-map", import.meta.url)], ["pin", "pin"]]) {
    await sh(`cat >/tmp/${name} && chmod +x /tmp/${name}`, new Uint8Array(await readFile(path)));
  }
  const items = Array.from({ length: 12 }, (_, i) => i);
  const iterations = 120000;
  const expected = createHash("sha256");
  for (const i of items) {
    let sum = 0;
    for (let k = 0; k < iterations; k++) sum += (k * (i + 1)) % 97;
    expected.update(`${i} ${sum}\n`);
  }
  const digest = expected.digest("hex");
  await sh("cat >/tmp/item && chmod +x /tmp/item", `#!/bin/sh
exec awk -v j="$1" 'BEGIN {
  for (k = 0; k < ${iterations}; k++) sum += (k * (j + 1)) % 97
  print j, sum
}' > "/tmp/item.$1"`);
  const affinity = (await sh(`/tmp/fabric-map sh -c 'awk "/^Cpus_allowed_list:/ { print \\$2 }" /proc/self/status' child ::: ${items.join(" ")}`)).split(/\s+/);
  assert.equal(affinity.length, items.length);
  assert.deepEqual([...new Set(affinity)].sort(), ["0-1", "2-3"]);
  const runs = [];
  for (const arm of ["free", "home", "primary", "primary", "home", "free"]) {
    const command = arm === "home" ? `/tmp/fabric-map /tmp/item ::: ${items.join(" ")}` :
      `printf '%s\\n' ${items.join(" ")} | ${arm === "primary" ? `/tmp/pin ${masks.primary} ` : ""}xargs -n1 -P${cpus} /tmp/item`;
    const run = await measure(arm, `rm -f /tmp/item.*\n${command}\ncat /tmp/item.* | sort -n | sha256sum | cut -d' ' -f1`, { work: "ordinary executables" });
    assert.equal(run.digest, digest);
    runs.push(run);
  }
  return { ...report(), items: items.length, iterations, digest, affinity, runs };
});
console.log(JSON.stringify(receipt, null, 2));
