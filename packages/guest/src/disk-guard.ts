import type { Duplex } from "node:stream";
import { createInterface } from "node:readline";
import { isRecord } from "@fabric/contract/wire";
import { diskFloorBytes } from "./work-disk.ts";

const intervalMs = 500;
const pauseBelow = diskFloorBytes / 2;
const resumeAbove = diskFloorBytes * 3 / 4;
const longestPauseMs = 5 * 60_000;

/**
 * Keep a guest on a growing work disk from filling its host, over QEMU's control channel. The guest is paused while
 * the host is short of space, so its filesystem never sees a failed write. QEMU also pauses it by itself when a write
 * finds no block at all. A guest that stays paused is ended, which frees its whole disk.
 */
export function guardGrowingDisk(channel: Duplex, freeBytes: () => number, end: (reason: Error) => void) {
  let pausedAt: number | undefined;
  const send = (execute: string) => channel.write(`${JSON.stringify({ execute })}\n`);
  channel.on("error", () => {}); // The VM's exit closes the channel.
  createInterface({ input: channel }).on("line", line => {
    const message: unknown = JSON.parse(line);
    if (!isRecord(message)) return;
    if ("QMP" in message) send("qmp_capabilities");
    if (message.event === "STOP") pausedAt ??= performance.now();
    if (message.event === "RESUME") pausedAt = undefined;
  });
  const timer = setInterval(() => {
    const free = freeBytes();
    if (pausedAt === undefined) {
      if (free < pauseBelow) send("stop");
    } else if (free >= resumeAbove) {
      send("cont");
    } else if (performance.now() - pausedAt > longestPauseMs) {
      clearInterval(timer);
      end(new Error(`The host ended this guest because it had only ${Math.floor(free / 2 ** 20)} MiB of disk space left for five minutes`));
    }
  }, intervalMs);
  channel.on("close", () => clearInterval(timer));
}
