// Stands in for native/coherent/run.py --session. Commands run as local processes in place of the coherent guest.
//   coherent-launcher.mjs PID_FILE AGENT_SHA256 [lose|one-host|refuse]
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { SpanFrameReader, spanFrameParts } from "@fabric/contract/span";

const [pidFile, agent, mode] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid));
if (mode === "refuse") {
  console.error("fabric coherent: primary host refused: 10 MiB available, 4608 MiB needed with the host reserve");
  process.exit(1);
}
const host = { cpus: 1, memoryMiB: 512 };
process.stdout.write(JSON.stringify({ agent, members: mode === "one-host" ? [host] : [host, host] }) + "\n");
const send = frame => { for (const part of spanFrameParts(frame)) process.stdout.write(part); };
const children = new Map();
const killAll = () => { for (const child of children.values()) child.kill("SIGKILL"); };
process.on("SIGTERM", () => { killAll(); process.exit(130); });
send({ t: "hello", member: "coherent", cpus: 2, kernel: "stand-in", arch: "aarch64" });

const reader = new SpanFrameReader();
for await (const bytes of process.stdin) reader.push(bytes, frame => {
  if (frame.t === "spawn") {
    const { id } = frame;
    const child = spawn(frame.path, frame.argv.slice(1), { stdio: "pipe" });
    children.set(id, child);
    child.stdin.on("error", () => {});
    if (frame.stdin === "null-device") child.stdin.end();
    child.stdout.on("data", data => send({ t: "out", id, fd: 1, data }));
    child.stderr.on("data", data => send({ t: "out", id, fd: 2, data }));
    child.on("close", (status, signal) => {
      children.delete(id);
      send({ t: "stats", id, userMs: 0, systemMs: 0, elapsedMs: 0, maxRssKiB: 0 });
      send({ t: "exit", id, ...(signal ? { signal: 9 } : { status }) });
    });
    if (mode === "lose") setTimeout(() => { killAll(); process.exit(1); }, 100);
  } else if (frame.t === "in") {
    children.get(frame.id)?.stdin.write(frame.data);
    send({ t: "credit", id: frame.id, fd: 0, bytes: frame.data.length });
  } else if (frame.t === "in-end") children.get(frame.id)?.stdin.end();
  else if (frame.t === "signal") children.get(frame.id)?.kill("SIGKILL");
});
