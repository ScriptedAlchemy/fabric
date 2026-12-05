// Can two members finish independent work faster than one? On a local pair
// (see local-pair.mjs), one small job per guest CPU - an awk process that
// fills and sums its own array - runs after a fresh boot either held to the
// primary's CPUs or over both members' CPUs. The work is the same in both.
//   one   pinned to the primary's CPUs: what one member alone can do
//   two   unpinned over both members
//   node lab/demos/fabric/independent-jobs.mjs <numa or residency kernel> <static AArch64 pin> [manifest]
import { readFile } from "node:fs/promises";
import { withPair } from "./local-pair.mjs";

const [kernelPath, pinPath, manifest] = process.argv.slice(2);
// JOB_ROUNDS lengthens each job: passes over its array (default 1).
const rounds = Number(process.env.JOB_ROUNDS ?? 1);
export const jobs = `rm -f /tmp/out*
n=$2; [ -n "$n" ] || n=1
for j in $(seq $1); do
  awk -v j=$j -v n=$n 'BEGIN { for (i = 0; i < 20000; i++) a[i] = i * j; for (r = 0; r < n; r++) for (i = 0; i < 20000; i++) s += a[i] % 7; print j, s }' > /tmp/out$j &
done; wait
[ "$(cat /tmp/out* | wc -l)" -eq $1 ] || { echo "only $(cat /tmp/out* | wc -l) of $1 jobs finished" >&2; exit 1; }
cat /tmp/out* | sort -n | sha256sum | cut -d" " -f1`;

if (import.meta.url === new URL(process.argv[1], "file:").href) {
  const results = [];
  let header;
  for (const arm of ["one", "two", "two", "one"]) {
    results.push(await withPair({ self: import.meta.url, kernelPath, manifest }, async ({ sh, measure, report, masks, cpus, log }) => {
      await sh("cat > /tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile(pinPath)));
      await sh("cat > /tmp/jobs.sh", jobs);
      header = report();
      const result = { arm, ...await measure(arm, `${arm === "one" ? `/tmp/pin ${masks.primary} ` : ""}sh /tmp/jobs.sh ${cpus} ${rounds}`, { work: "jobs" }) };
      log(JSON.stringify(result));
      return result;
    }));
  }
  if (new Set(results.map(r => r.digest)).size !== 1) throw new Error("the arms produced different output");
  console.log(JSON.stringify({ ...header, results }, null, 2));
}
