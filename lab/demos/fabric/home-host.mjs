// Does it matter which member a job runs on? The same serial, build-like job
// - compress up to 300 files into tmpfs, then hash the results - runs after a fresh
// boot of a local pair (see local-pair.mjs) in three ways:
//   home    pinned to the primary's CPUs, where the files and the kernel live
//   away    pinned to the secondary's CPUs
//   free    unpinned: Linux, with whatever kernel arguments are set, chooses
// It reports the pages each run pulled across and where the CPU time went.
//   node lab/demos/fabric/home-host.mjs <numa or residency kernel> <static AArch64 pin> [manifest]
import { readFile } from "node:fs/promises";
import { withPair } from "./local-pair.mjs";

const [kernelPath, pinPath, manifest] = process.argv.slice(2);
const job = `rm -rf /tmp/o; mkdir /tmp/o; i=0
find /bin /usr /lib /etc -type f 2>/dev/null | sort | head -300 > /tmp/files
while IFS= read -r f; do i=$((i + 1)); gzip -c "$f" > /tmp/o/$i.gz; done < /tmp/files
[ "$(ls /tmp/o | wc -l)" -eq "$(wc -l < /tmp/files)" ] || { echo "compressed $(ls /tmp/o | wc -l) of $(wc -l < /tmp/files) files" >&2; exit 1; }
cat /tmp/o/*.gz | sha256sum | cut -d" " -f1`;

const results = [];
let header;
for (const arm of ["home", "away", "free", "free", "away", "home"]) {
  results.push(await withPair({ self: import.meta.url, kernelPath, manifest }, async ({ sh, measure, report, masks, log }) => {
    await sh("cat > /tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile(pinPath)));
    await sh("cat > /tmp/job.sh", job);
    header = report();
    const mask = { home: masks.primary, away: masks.secondary }[arm];
    const result = { arm, ...await measure(arm, mask ? `/tmp/pin ${mask} sh /tmp/job.sh` : "sh /tmp/job.sh", { work: "compress" }) };
    log(JSON.stringify(result));
    return result;
  }));
}
// Each arm is its own boot, so the digests are compared here.
if (new Set(results.map(r => r.digest)).size !== 1) throw new Error("the arms produced different output");
console.log(JSON.stringify({ ...header, results }, null, 2));
