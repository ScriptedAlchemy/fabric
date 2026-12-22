/**
 * Stops this process as SIGTERM would once the process that started it has gone, killed or not. The kernel then gives
 * it another parent. A service manager stays the parent of what it starts, so its services run on.
 */
export function stopWithParent() {
  const parent = process.ppid;
  const timer = setInterval(() => {
    if (process.ppid === parent) return;
    clearInterval(timer);
    process.stderr.write("fabric: Stopping, because the process that started this command has ended. Start it with --keep-running to let it outlive that process.\n");
    process.kill(process.pid, "SIGTERM");
  }, 1_000).unref();
}
