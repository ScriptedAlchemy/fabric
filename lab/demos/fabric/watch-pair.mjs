// Follow a PAIR_LIVE file (see local-pair.mjs) and print each line for a
// person: rates per second, the phase, both members' CPU and what the hottest
// units hold. Prints the file so far, then waits for more; ^C to stop.
//   node lab/demos/fabric/watch-pair.mjs <file>
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";

const [path] = process.argv.slice(2);
if (!path) throw new TypeError("usage: watch-pair.mjs <PAIR_LIVE file>");

const rate = (n, seconds) => {
  const r = seconds > 0 ? n / seconds : 0;
  return r >= 1e6 ? (r / 1e6).toFixed(1) + "M" : r >= 1e3 ? (r / 1e3).toFixed(1) + "k" : r.toFixed(r < 10 ? 1 : 0);
};
const pad = (text, width) => String(text).padEnd(width);

function format(record) {
  if (record.type === "start") return `── ${record.at}  ${record.script ?? ""}  ${record.cpus} vCPUs (${record.perMember}+${record.perMember}) over ${record.transport}, a line every ${record.seconds}s`;
  if (record.type === "stop") return `── guest stopped at ${record.t}s`;
  const { t, dt, phase, faults, readFaults, writeFaults, waits, waitUs, sentMiB, busyJiffies, kwmove = {}, kinds = [], top = [] } = record;
  const head = `${pad(t.toFixed(1) + "s", 8)} ${pad(phase ?? "-", 8)} ${pad("+" + dt.toFixed(2) + "s", 7)}`;
  // A phase boundary can leave a sliver of an interval: counts mean more than rates there.
  const lines = [dt < 0.2 ? `${head} faults ${faults} (r ${readFaults} w ${writeFaults})  waits ${waits} ~${waitUs}µs  wire ${sentMiB} MiB  cpu jiffies ${busyJiffies.join(" | ")}`
    // /proc/stat counts USER_HZ = 100 jiffies a second, so jiffies per second is percent of one CPU.
    : `${head} faults ${pad(rate(faults, dt) + "/s", 8)} (r ${rate(readFaults, dt)} w ${rate(writeFaults, dt)})`
      + `  waits ${rate(waits, dt)}/s ~${waitUs}µs  wire ${(sentMiB / dt).toFixed(1)} MiB/s  cpu ${busyJiffies.map(n => `${Math.round(n / dt)}%`).join(" | ")}`];
  const named = top.reduce((n, unit) => n + unit.share, 0);
  if (kinds.length) lines.push(`${" ".repeat(25)}top ${top.length} units ${named.toFixed(0)}%: ` + kinds.slice(0, 5).map(k => `${k.share}% ${k.name}`).join(" · "));
  const moved = Object.entries(kwmove).filter(([, n]) => n);
  if (moved.length) lines.push(`${" ".repeat(25)}kwmove ` + moved.map(([key, n]) => `${key} +${n}`).join("  "));
  return lines.join("\n");
}

let file;
while (!file) file = await open(path).catch(error => error.code === "ENOENT" ? delay(500) : Promise.reject(error));
let offset = 0, partial = "";
const decoder = new StringDecoder("utf8");
const buffer = Buffer.alloc(1 << 16);
for (;;) {
  const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
  if (!bytesRead) { await delay(500); continue; }
  offset += bytesRead;
  const lines = (partial + decoder.write(buffer.subarray(0, bytesRead))).split("\n");
  partial = lines.pop();
  for (const line of lines) if (line.trim()) console.log(format(JSON.parse(line)));
}
