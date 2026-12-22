// Runs as the root command in a live Span's origin guest. It reads one JSON order per line on stdin, places each
// runner on another member, and reports load and exits as JSON lines on stdout.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [runner, finishMs, ...names] = process.argv.slice(1);
const jobs = new Set();
let draining = false;

const members = new Map(); // By boot ID, which tells where Span placed a runner.
const tell = report => process.stdout.write(JSON.stringify(report) + "\n");
const place = (placement, argv, stdin) => spawn("/bin/sh", ["-c", ...argv],
  { stdio: [stdin, "pipe", "pipe"], env: { ...process.env, ...placement } });

// Each member first shuts its jobs off from private networks. If that fails it reports no load and takes no runner.
const meterScript = `set -e
boot=$(cat /proc/sys/kernel/random/boot_id)
ip route replace 10.0.2.3/32 dev eth0
for range in 10.0.2.0/25 10.0.2.128/25 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do
  ip route replace prohibit "$range"
done
sysctl -q -w net.ipv6.conf.eth0.disable_ipv6=1
while :; do echo "$boot"; grep ^cpu /proc/stat; grep -E '^Mem(Total|Available)' /proc/meminfo; echo; sleep 2; done`;

function measure(member) {
  // Only this command has to run on one named member.
  const meter = place({ FABRIC_SPAN_TARGET: member }, [meterScript], "ignore");
  let text = "", last;
  meter.stdout.setEncoding("utf8").on("data", chunk => {
    const samples = (text += chunk).split("\n\n");
    text = samples.pop();
    for (const sample of samples) {
      members.set(sample.slice(0, sample.indexOf("\n")), member);
      const ticks = sample.match(/^cpu .*$/m)[0].trim().split(/\s+/).slice(1, 9).map(Number);
      const now = { idle: ticks[3] + ticks[4], total: ticks.reduce((sum, n) => sum + n, 0) };
      const cpus = sample.match(/^cpu\d/gm).length;
      const mib = name => Math.floor(Number(sample.match(new RegExp(`^${name}: +(\\d+)`, "m"))[1]) / 1024);
      if (last && now.total > last.total) {
        tell({ load: { name: member, cpus, idle: cpus * Math.max(0, now.idle - last.idle) / (now.total - last.total),
          memoryMiB: mib("MemTotal"), availableMiB: mib("MemAvailable") } });
      }
      last = now;
    }
  });
  meter.stderr.on("data", chunk => process.stderr.write(chunk));
  // A meter ends only with its member. Without any member left the Span is of no use.
  meter.on("error", () => {}).on("close", () => {
    tell({ gone: member });
    names.splice(names.indexOf(member), 1);
    if (!names.length) process.stdout.write("", () => process.exit(1));
  });
}

function start({ id, stdin }) {
  jobs.add(id);
  // Span picks the member. The origin runs no jobs.
  const job = place({ FABRIC_SPAN: "remote" }, [`cat /proc/sys/kernel/random/boot_id; unset FABRIC_SPAN; exec "$@"`,
    "runner", ...JSON.parse(runner), id], "pipe");
  let placed = false;
  createInterface({ input: job.stdout }).on("line", line => {
    if (placed) return process.stderr.write(`${id}: ${line}\n`);
    placed = true;
    tell({ placed: { id, member: members.get(line) ?? "" } });
  });
  createInterface({ input: job.stderr }).on("line", line => process.stderr.write(`${id}: ${line}\n`));
  let ended = false;
  const end = exit => {
    if (ended) return;
    ended = true;
    jobs.delete(id);
    tell({ exit: { id, ...exit } });
    finish();
  };
  job.on("error", error => { process.stderr.write(`${id}: ${error.message}\n`); end({ code: 126 }); });
  // A runner that is lost with its member dies by SIGKILL, which a shell reports as 137.
  job.on("close", code => end(code === null || code === 137 ? {} : { code }));
  job.stdin.on("error", () => {});
  job.stdin.end(Buffer.from(stdin ?? "", "base64"));
}

function finish() {
  // Exiting ends the Span, and with it everything still running on a member.
  if (draining && !jobs.size) process.stdout.write("", () => process.exit(0));
}

for (const name of [...names]) measure(name);
createInterface({ input: process.stdin }).on("line", line => {
  const order = JSON.parse(line);
  if (order.start) start(order.start);
  if (order.drain && !draining) {
    draining = true;
    setTimeout(() => process.exit(0), Number(finishMs));
    finish();
  }
}).on("close", () => process.exit(1));
