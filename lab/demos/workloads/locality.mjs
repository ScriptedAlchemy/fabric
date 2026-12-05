// node lab/demos/workloads/locality.mjs KERNEL STATIC_ARM64_LOCALITY [MANIFEST]
// Prints phase receipts with guest timing and finishing CPUs. The executable
// checks each sum, and measure() compares its digest across placements and runs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { withPair } from "../fabric/local-pair.mjs";

const [kernelPath, executable, manifest] = process.argv.slice(2);
await withPair({ self: import.meta.url, kernelPath, manifest }, async ({ vm, cpus, perMember, sh, measure, report }) => {
  if (!executable) throw new Error("Expected a static AArch64 build of lab/demos/workloads/locality.c");
  assert.ok(perMember >= 2, "The affinity comparison needs two primary vCPUs");
  await vm.mount("/benchmark", { locality: new Uint8Array(await readFile(executable)) }, { readOnly: true });
  await sh("cp /benchmark/locality /tmp/locality && chmod 700 /tmp/locality");

  const remote = cpus - 1;
  const cases = [["sequential", remote], ["permuted", remote],
    ...["shared", "adjacent", "separated"].flatMap(mode => [[mode, 1], [mode, remote], [mode, -1]])];
  const phases = [];
  for (let rep = 0; rep < 3; ++rep) {
    for (const [mode, cpu] of rep % 2 ? [...cases].reverse() : cases) {
      const phase = await measure(`${mode}-${cpu}-${rep}`, `output=$(/tmp/locality ${mode} ${cpu})
printf '%s\n' "$output" > /tmp/locality-result
printf '%s\n' "\${output##* }" | sha256sum | cut -d ' ' -f 1`, { work: mode });
      const output = await sh("cat /tmp/locality-result");
      const match = /^kernelMs=([0-9.]+) (?:cpus=(\d+,\d+) )?sum=(\d+)$/.exec(output);
      assert.ok(match, output);
      phases.push({ ...phase, mode, cpu, rep, kernelMs: Number(match[1]), finishedOn: match[2], sum: Number(match[3]) });
    }
  }
  console.log(JSON.stringify({ ...report(), phases }, null, 2));
});
