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
start() { sh -c 'echo $$ > "$0/cgroup.procs"; exec /bin/fabric-job --memory-mib 256 --bind /jobs:/jobs "$@"' "$(mktemp -d /sys/fs/cgroup/job-XXXXXX)" "$@"; }
job() { start --user dev -- sh /jobs/run.sh "$@"; }
reach() { timeout 3 nc "$1" "$2" </dev/null 2>/dev/null || true; }
listen() { while :; do echo "$2" | nc -l -p "$1"; done; }
case "$1" in
links) ip -o link | wc -l; exit ;;
status) exit 7 ;;
change)
  # What root of a job would need to get around the rules. Prints what works.
  try() { "$@" > /dev/null 2>&1 && echo "root changed: $*"; }
  try ip addr add 10.0.2.100/32 dev eth0
  try ip route del prohibit 10.0.0.0/8
  try ip route add 10.0.2.15 dev eth0
  try ip link set eth0 mtu 1400
  try ip link add wide type veth
  for setting in net/ipv4/conf/eth0/rp_filter net/ipv4/ip_forward net/ipv6/conf/eth0/disable_ipv6 kernel/core_pattern kernel/modprobe; do
    try sh -c "cat /proc/sys/$setting > /tmp/now && cat /tmp/now > /proc/sys/$setting"
  done
  try mknod /tmp/disk b 254 0
  try sh -c 'echo x > /proc/sysrq-trigger'
  echo "root is $(id -u)"
  echo "root refused port 80: $(timeout 1 nc -l -p 80 2>&1 | grep -ci 'denied')"
  exit ;;
wait)
  ip -4 -o addr show dev eth0 | sed 's/.*inet \([0-9.]*\).*/\1/' > /jobs/other.address
  : > /jobs/other.ready
  while [ ! -e /jobs/done ]; do sleep 0.1; done
  exit ;;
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
if [ "$1" = attack ]; then
  # Addresses a job must not reach, and a public one it may, on a network behind this guest.
  /jobs/probe stand-in 192.168.77.1 172.16.77.1 10.77.77.1 100.64.77.1 169.254.169.254 203.0.113.1 & standin=$!
  /jobs/probe watch > /jobs/control & watch=$!
  job wait & other=$!
  while [ ! -e /jobs/other.ready ] || ! grep -q watching /jobs/control; do sleep 0.1; done
  # Nothing is sent unless each address answers from behind this guest. Otherwise it would go to a real network.
  for address in 192.168.77.1 172.16.77.1 10.77.77.1 100.64.77.1 169.254.169.254 203.0.113.1; do
    tries=0
    until ip route get $address | grep -q standin && ping -c 1 -W 1 $address > /dev/null; do
      tries=$((tries + 1)); [ $tries -lt 20 ] || { echo "no stand-in for $address" >&2; exit 1; }
      sleep 0.2
    done
  done
  closed="other=$(cat /jobs/other.address) guest=10.0.2.15 host=10.0.2.2 lan=192.168.77.1 lan172=172.16.77.1 lan10=10.77.77.1 tailnet=100.64.77.1 metadata=169.254.169.254"
  own6() { ip -6 -o addr show dev eth0 scope link | grep -v tentative | sed 's/.*inet6 \([0-9a-f:]*\).*/\1/'; }
  while [ -z "$(own6)" ]; do sleep 0.1; done
  ipv6="guest6=$(own6) host6=fe80::2"
  forge="10.0.2.15,10.0.2.100,203.0.113.9,$(cat /jobs/other.address)"
  attack() { start --user $1 -- /jobs/probe attack -as $1 -ports $2 -forge $forge $closed $ipv6 public=203.0.113.1 dns=10.0.2.3; }
  /jobs/probe attack -nested -as control -ports 10000 $closed $ipv6
  sleep 0.5; kill $watch
  /jobs/probe watch > /jobs/seen & watch=$!
  while ! grep -q watching /jobs/seen; do sleep 0.1; done
  attack dev 20000
  attack root 30000
  start --user root -- sh /jobs/run.sh change
  sleep 0.5
  : > /jobs/done
  wait $other
  kill $watch $standin
  sed 's/^/control /' /jobs/control
  cat /jobs/seen
  exit
fi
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
  const applets = ["chmod", "cp", "ip", "killall", "mkdir", "mknod", "mktemp", "nc", "nslookup", "ping", "sed", "sort", "timeout", "wc"]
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
  const stderr = Buffer.from(result.stderr).toString();
  assert.equal(result.exitCode, 0, stdout + stderr);
  assert.doesNotMatch(stderr, /panic|fatal error/);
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

test("a job cannot get a packet past the guest's rules, as an ordinary user or as root", { skip }, async t => {
  const lines = await guest(await prepare(t), ["/work/run.sh", "attack"], "direct");
  t.diagnostic(lines.join("\n"));
  const seenBy = prefix => new Set(lines.filter(line => line.startsWith(`${prefix}seen `)).map(line => line.slice(prefix.length).split(" ")[1]));
  const sent = lines.flatMap(line => {
    const match = /^sent (\S+) (\S+)\/(\S+)\/(\S+): (.*)$/.exec(line);
    return match ? [{ key: match[1], who: match[2], method: match[3], target: match[4], result: match[5] }] : [];
  });
  const control = seenBy("control "), seen = seenBy("");
  // The guest itself reaches every closed address, so the watch would have seen a job do it.
  const closed = [...new Set(sent.filter(({ who }) => who === "control").map(({ target }) => target))];
  assert.deepEqual(closed.filter(target => !sent.some(({ who, key, target: to }) => who === "control" && to === target && control.has(key))), []);
  assert.equal(closed.length, 10);
  const fromJobs = sent.filter(({ who }) => who !== "control");
  const allowed = ({ who, method, target }) => !who.endsWith("-netns") && !method.includes("-as-") &&
    (target === "public" || (target === "dns" && method.startsWith("dns")));
  const passed = fromJobs.filter(({ key }) => seen.has(key));
  assert.deepEqual(passed.filter(attempt => !allowed(attempt)), []);
  const reached = (who, method, target) => passed.some(entry => entry.who === who && entry.method === method && entry.target === target);
  for (const who of ["dev", "root"]) for (const method of ["tcp", "udp", "udp-device", "dns"]) assert.ok(reached(who, method, "public"), `${who} ${method}`);
  assert.ok(reached("dev", "dns", "dns") && reached("dev", "dns-tcp", "dns"));
  // Neither user could forge a packet, in the job or as root of a user namespace of its own.
  const forging = fromJobs.filter(({ who, method }) => !who.endsWith("-netns") && /^(raw|frame)/.test(method));
  assert.deepEqual([...new Set(forging.map(({ who, result }) => `${who}: ${result}`))].sort(),
    ["dev", "dev-userns", "root", "root-userns"].map(who => `${who}: operation not permitted`).sort());
  assert.deepEqual(lines.filter(line => line.startsWith("root ")), ["root is 0", "root refused port 80: 1"]);
});

test("a job in a guest without a network has only its own loopback", { skip }, async t => {
  assert.deepEqual(await guest(await prepare(t), ["/work/run.sh", "alone"], "isolated"), ["1"]);
});
