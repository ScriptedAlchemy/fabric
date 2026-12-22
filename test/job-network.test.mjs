import "./private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { probeNativeJob, runNativeJob } from "@fabric/guest/native-job";
import { prepareRoot } from "@fabric/guest/root-image";
import { buildSpanProof, spanBuildUnavailable } from "../scripts/build-span.mjs";
import { busyboxRoot, cpioFile } from "./root-tar.mjs";

const probe = await probeNativeJob();
const skip = process.platform !== "linux" ? "needs Linux" : spanBuildUnavailable() || (!probe.available && probe.reason);

// Prints one line for each check. A connection is shown by what the listener says, a refusal by nothing.
const script = String.raw`
# A span member starts the launcher in a cgroup of its own, which the launcher limits.
job() { sh -c 'echo $$ > "$0/cgroup.procs"; exec /bin/fabric-job --memory-mib 256 --user dev --bind /jobs:/jobs -- sh /jobs/run.sh "$@"' "$(mktemp -d /sys/fs/cgroup/job-XXXXXX)" "$@"; }
reach() { timeout 3 nc "$1" "$2" </dev/null 2>/dev/null || true; }
listen() { while :; do echo "$2" | nc -l -p "$1"; done; }
case "$1" in
links) ip -o link | wc -l; exit ;;
status) exit 7 ;;
server)
  ip -4 -o addr show dev eth0 | sed 's/.*inet \([0-9.]*\).*/\1/' > /jobs/$2.address
  listen 8080 "from $2" &
  sleep 0.5
  echo "$2 own port: $(reach 127.0.0.1 8080)"
  : > /jobs/$2.ready
  while [ ! -e /jobs/done ]; do sleep 0.1; done
  exit ;;
client)
  # A socket bound to the interface ignores the job's own routes, and needs no privilege.
  for via in "" eth0; do
    echo "job to job $via: $(/jobs/probe dial $(cat /jobs/a.address):8080 $via)"
    echo "job to guest $via: $(/jobs/probe dial 10.0.2.15:8081 $via)"
    echo "job to host $via: $(/jobs/probe dial 10.0.2.2:$2 $via)"
  done
  echo "job to dns: $(nslookup fabric.invalid 10.0.2.3 2>&1 | grep -c 'timed out')"
  : > /jobs/asked
  while [ ! -e /jobs/open ]; do sleep 0.1; done
  echo "without the guest's rule: $(/jobs/probe dial 10.0.2.15:8081 eth0)"
  exit ;;
esac
cp /work/span-proof /bin/fabric-job
echo +memory > /sys/fs/cgroup/cgroup.subtree_control; echo +pids > /sys/fs/cgroup/cgroup.subtree_control
mkdir -p /span-local /jobs; chmod 777 /jobs; cp /work/run.sh /jobs; cp /work/span-proof /jobs/probe; chmod 755 /jobs/run.sh /jobs/probe
[ "$1" != alone ] || { job links; exit; }
echo 0 > /proc/sys/net/ipv4/icmp_ratelimit # Otherwise only the first refusal in a second is heard.
listen 8081 guest > /dev/null & guest=$!
sleep 0.2
echo "guest to host: $(reach 10.0.2.2 $1)"
echo "guest to guest: $(reach 10.0.2.15 8081)"
job server a & a=$!; job server b & b=$!
while [ ! -e /jobs/a.ready ] || [ ! -e /jobs/b.ready ]; do sleep 0.1; done
echo "addresses: $(sort -u /jobs/a.address /jobs/b.address | wc -l)"
job client $1 & client=$!
while [ ! -e /jobs/asked ]; do sleep 0.1; done
ip rule del pref 21
: > /jobs/open
wait $client
: > /jobs/done
wait $a $b
for i in 1 2 3 4 5 6 7 8 9 10; do ip -o link | grep -q job || break; sleep 0.2; done
echo "left over: $(ip -o link | grep -c job)"
job status; echo "status: $?"
kill $guest; killall nc
`;

async function prepare(t) {
  const dir = await mkdtemp(join(process.env.FABRIC_HOME, "job-network-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  buildSpanProof(dir, process.arch === "x64" ? "amd64" : "arm64");
  await writeFile(join(dir, "run.sh"), script);
  const initramfs = gunzipSync(await readFile(join(probe.imageDir, "initramfs.cpio.gz")));
  const applets = ["chmod", "cp", "ip", "killall", "mkdir", "nc", "nslookup", "sed", "sort", "timeout", "wc"]
    .map(applet => ({ path: `bin/${applet}`, type: "symlink", mode: 0o777, target: "busybox" }));
  await writeFile(join(dir, "root.tar"), busyboxRoot(cpioFile(initramfs, "bin/busybox"), applets));
  return dir;
}

async function guest(dir, args, network) {
  await using image = await prepareRoot(join(dir, "root.tar"), { cacheDir: join(dir, "roots") });
  const result = await runNativeJob("/bin/sh", args, {
    cpus: 2, memoryMiB: 512, timeoutMs: 30_000, network, root: image, mounts: [{ host: dir, guest: "/work" }],
  });
  const stdout = Buffer.from(result.stdout).toString();
  assert.equal(result.exitCode, 0, stdout + Buffer.from(result.stderr).toString());
  return stdout.trim().split("\n").sort();
}

test("jobs in one guest listen on one port and reach neither each other, the guest nor the host", { skip }, async t => {
  const server = createServer(socket => socket.on("error", () => {}).end("host\n")).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  assert.deepEqual(await guest(await prepare(t), ["/work/run.sh", String(server.address().port)], "direct"), [
    "a own port: from a", "addresses: 2", "b own port: from b",
    "guest to guest: guest", "guest to host: host",
    "job to dns: 0", "job to guest : permission denied", "job to guest eth0: no route to host",
    "job to host : permission denied", "job to host eth0: no route to host",
    "job to job : permission denied", "job to job eth0: no route to host",
    "left over: 0", "status: 7", "without the guest's rule: guest",
  ]);
});

test("a job in a guest without a network has only its own loopback", { skip }, async t => {
  assert.deepEqual(await guest(await prepare(t), ["/work/run.sh", "alone"], "isolated"), ["1"]);
});
