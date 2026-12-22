import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

let ownStart: string | undefined;

/** When a process started, or nothing when the host does not say. A number can be in use again after a crash, a start cannot. */
export function processStart(pid: number) {
  if (pid === process.pid && ownStart) return ownStart;
  try {
    let start;
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22 is in ticks since boot. The parenthesized process name can contain spaces and ')'.
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      if (ticks) start = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() + ":" + ticks;
    } else if (process.platform === "darwin") {
      start = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="],
        { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
    }
    if (pid === process.pid) ownStart = start;
    return start;
  } catch { return undefined; }
}
