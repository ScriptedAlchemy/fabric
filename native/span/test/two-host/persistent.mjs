import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [build, origin, peer, share] = process.argv.slice(2);
const { openSpan } = await import(pathToFileURL(join(build, "packages/cli/src/span-open.ts")));
await using span = await openSpan({ origin, providers: [origin, peer], backend: "native-vm", cpus: 5, memoryMiB: 4096,
  mounts: [{ export: share, at: "/work" }], signal: AbortSignal.timeout(120_000) });
const sh = (script, options = {}) => span.run("/bin/sh", ["-ec", script], { env: { FABRIC_SPAN: "local" }, ...options });
const first = await sh(`
(
  while [ ! -e /work/allow-a ]; do sleep .05; done
  FABRIC_SPAN=remote /bin/sh -ec '
    cat /proc/sys/kernel/random/boot_id > /work/a-boot.tmp
    mv /work/a-boot.tmp /work/a-boot
    while [ ! -e /work/release-a ]; do sleep .05; done
    touch /work/a-done
  ' </dev/null
) </dev/null >/dev/null 2>&1 &
cat /proc/sys/kernel/random/boot_id`);
assert.equal(first.exitCode, 0, JSON.stringify(first));
const originBoot = first.stdout.trim();
const abort = new AbortController();
let output = "";
const reason = new Error("cancel B only");
await assert.rejects(sh(`
FABRIC_SPAN=remote /bin/sh -ec '
  setsid /bin/sh -ec "
    echo \\$\\$ > /work/b-pid.tmp
    mv /work/b-pid.tmp /work/b-pid
    exec /bin/sleep 1000
  " </dev/null >/dev/null 2>&1 &
  while [ ! -e /work/b-pid ]; do sleep .05; done
' </dev/null
touch /work/allow-a
while [ ! -e /work/a-boot ]; do sleep .05; done
echo cancel-now
while :; do sleep 1; done
`, {
  signal: abort.signal,
  onStdout(bytes) {
    output += bytes.toString();
    if (output.includes("cancel-now\n")) abort.abort(reason);
  },
}), error => error === reason);

const third = await sh(`
FABRIC_SPAN=remote /bin/sh -ec '
  read -r a < /work/a-boot
  read -r b < /work/b-pid
  here=$(cat /proc/sys/kernel/random/boot_id)
  [ \"$here\" = \"$a\" ]
  while read -r pid comm state rest < \"/proc/$b/stat\" 2>/dev/null && [ \"$state\" != Z ]; do sleep .05; done
  touch /work/release-a
  while [ ! -e /work/a-done ]; do sleep .05; done
  echo \"$here\"
' </dev/null`);
assert.equal(third.exitCode, 0, JSON.stringify(third));
assert.notEqual(third.stdout.trim(), originBoot);

// Compress a real source archive in independent workers. Verify each output by
// decompression, and use a barrier so the default scheduler sees the entire burst.
const archive = process.env.FABRIC_WORKLOAD_SHA256;
let workload;
if (archive) {
  const compressed = await sh(`
  for i in $(seq 12); do
    /bin/sh -ec '
      id=$1
      cat /proc/sys/kernel/random/boot_id > "/work/source-$id.ready"
      while [ ! -e /work/compress ]; do sleep .05; done
      FABRIC_SPAN=local /bin/gzip -c /work/workload.tar > "/work/source-$id.gz"
    ' worker "$i" </dev/null &
  done
  for i in $(seq 12); do while [ ! -s "/work/source-$i.ready" ]; do sleep .05; done; done
  touch /work/compress
  wait`, { env: { FABRIC_SPAN: "" } });
  assert.equal(compressed.exitCode, 0, JSON.stringify(compressed));
  const verified = await sh(`
    for i in $(seq 12); do
      gzip -dc "/work/source-$i.gz" > "/tmp/recovered-$i.tar" || exit 1
      digest=$(sha256sum "/tmp/recovered-$i.tar")
      rm "/tmp/recovered-$i.tar"
      read -r id < "/work/source-$i.ready"
      printf "%s %s %s\\n" "$i" "$id" "\${digest%% *}"
    done`);
  assert.equal(verified.exitCode, 0, JSON.stringify(verified));
  const outputs = verified.stdout.trim().split("\n").map(line => line.split(" "));
  assert.deepEqual(outputs.map(([number]) => Number(number)), Array.from({ length: 12 }, (_, i) => i + 1));
  const origins = { origin: 0, peer: 0 };
  for (const [, boot, digest] of outputs) {
    assert.equal(digest, archive);
    if (boot === originBoot) origins.origin++;
    else {
      assert.equal(boot, third.stdout.trim());
      origins.peer++;
    }
  }
  assert.ok(origins.origin > 0 && origins.peer > 0);
  assert.equal(compressed.processes.filter(process =>
    process.argv0 === "/bin/sh" && process.provider.name === peer && process.exit.status === 0).length, origins.peer);
  workload = { archive, ...origins, outputs: outputs.length };
}
const report = await span.close();
assert.equal(report.error, undefined);
assert.ok(report.members.every(member => member.backend.kind === "native-vm" && member.backend.hypervisor === "kvm"));
console.log(JSON.stringify({ originBoot, peerBoot: third.stdout.trim(), detachedBStopped: true, earlierACompleted: true, workload, report }, null, 2));
