// Runs as the root command in a live Span's origin guest. It reads one JSON order per line on stdin, starts each
// runner on the member the order names, and reports load and exits as JSON lines on stdout.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [runner, finishMs, ...names] = process.argv.slice(1);
const jobs = new Set();
let draining = false;

const tell = report => process.stdout.write(JSON.stringify(report) + "\n");
// The dispatcher has measured which member has the memory for a runner. Span does not weigh memory, so the runner has to
// run there.
const place = (member, argv, stdin) => spawn("/bin/sh", ["-c", ...argv],
  { stdio: [stdin, "pipe", "pipe"], env: { ...process.env, FABRIC_SPAN_TARGET: member } });

const meterScript =
  "while :; do grep ^cpu /proc/stat; grep -E '^Mem(Total|Available)' /proc/meminfo; echo; sleep 5; done";

function measure(member) {
  const meter = place(member, [meterScript], "ignore");
  let text = "", last;
  meter.stdout.setEncoding("utf8").on("data", chunk => {
    const samples = (text += chunk).split("\n\n");
    text = samples.pop();
    for (const sample of samples) {
      const ticks = sample.match(/^cpu .*$/m)[0].trim().split(/\s+/).slice(1, 9).map(Number);
      const now = { idle: ticks[3], waiting: ticks[4], total: ticks.reduce((sum, n) => sum + n, 0) };
      const cpus = sample.match(/^cpu\d/gm).length;
      const mib = name => Math.floor(Number(sample.match(new RegExp(`^${name}: +(\\d+)`, "m"))[1]) / 1024);
      if (last && now.total > last.total) {
        const share = state => cpus * Math.max(0, now[state] - last[state]) / (now.total - last.total);
        tell({ load: { name: member, cpus, idle: share("idle"), waiting: share("waiting"),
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

function start({ id, member, stdin }) {
  jobs.add(id);
  const job = place(member, [`export FABRIC_CI_MEMBER="$FABRIC_SPAN_TARGET"; unset FABRIC_SPAN_TARGET; exec "$@"`, "runner", ...JSON.parse(runner), id], "pipe");
  // GitHub has the job's log. Only the end of the runner's own output is kept, in memory, because a write to a slow
  // disk would hold up every job of this Span.
  let tail = "";
  for (const stream of [job.stdout, job.stderr]) {
    stream.setEncoding("utf8").on("data", chunk => { tail = (tail + chunk).slice(-2000); });
  }
  let ended = false;
  const end = exit => {
    if (ended) return;
    ended = true;
    jobs.delete(id);
    tell({ exit: { id, tail, ...exit } });
    finish();
  };
  job.on("error", error => { tail = error.message; end({ code: 126 }); });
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
