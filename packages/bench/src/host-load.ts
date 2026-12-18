import { execFile } from "node:child_process";
import { loadavg } from "node:os";
import { basename } from "node:path";
import { promisify } from "node:util";
import { isText } from "./derive.ts";
import type { HostLoad } from "./types.ts";

const execute = promisify(execFile);

export function readLoadAverage(): readonly [number, number, number] {
  const [one, five, fifteen] = loadavg();
  if (one === undefined || five === undefined || fifteen === undefined) throw new Error("Missing host load averages");
  return [one, five, fifteen];
}

export async function sampleLocalHostLoad(): Promise<HostLoad> {
  const loadAverage = readLoadAverage();
  const sample = await execute("ps", ["-A", "-o", "pid=", "-o", "pcpu=", "-o", "comm="], {
    timeout: 1000, env: { ...process.env, LC_ALL: "C" },
  }).catch(() => undefined);
  if (!sample) return { loadAverage };
  const busiest = sample.stdout.split("\n").flatMap(row => {
    const match = /^\s*(\d+)\s+(\d+(?:\.\d+)?)\s+(.+)$/.exec(row);
    const command = match?.[3] && basename(match[3].trim());
    const cpu = Number(match?.[2]);
    if (!isText(command) || command === "ps" || Number(match?.[1]) === process.pid || !(cpu > 0)) return [];
    return [{ command, cpu }];
  }).sort((a, b) => b.cpu - a.cpu).slice(0, 5).map(entry => entry.command);
  return { loadAverage, busiest };
}
