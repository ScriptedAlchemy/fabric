import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { field } from "@fabric/contract/wire";

// Read as this module loads, which is before any command runs. command.ts imports it first.
const parent = process.ppid;

function ended(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return field(error, "code") === "ESRCH"; }
}

/** A process's group and session. macOS shows no session. */
function processGroup(pid: number) {
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The name in parentheses can hold spaces. The state, parent, group and session follow it.
    const [, , group, session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ").map(Number);
    return { group: group!, session };
  }
  return { group: Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" })), session: undefined };
}

/**
 * Whether the starting process had already ended when this one read its parent. A script and what it starts share a
 * process group and a session, so its command is left with a dead group leader and a parent from another session. A
 * service manager makes each service lead its own group. In a pipeline the leader can end first, but the shell stays.
 */
function startedByNobody() {
  try {
    const { group, session } = processGroup(process.pid);
    return ended(group) && (parent === 1 || session !== undefined && processGroup(parent).session !== session);
  } catch { return false; }
}

/**
 * Stops this process as SIGTERM would once the process that started it has gone, killed or not. The kernel then gives
 * it another parent. A service manager stays the parent of what it starts, so its services run on.
 */
export function stopWithParent() {
  const orphaned = startedByNobody();
  const timer = setInterval(() => {
    if (!orphaned && process.ppid === parent) return;
    clearInterval(timer);
    process.stderr.write("fabric: Stopping, because the process that started this command has ended. Start it with --keep-running to let it outlive that process.\n");
    process.kill(process.pid, "SIGTERM");
  }, 1_000).unref();
}
