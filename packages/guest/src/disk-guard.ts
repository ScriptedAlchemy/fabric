import { fstatSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { isRecord } from "@fabric/contract/wire";

const intervalMs = 500;
const longestPauseMs = 5 * 60_000;

export interface Watcher {
  /** QEMU paused the guest, or lets it run again. */
  readonly paused: (paused: boolean) => void;
  readonly end: (reason: Error) => void;
}

interface Guest {
  /** The disk's open file. */
  readonly fd: number;
  readonly send: (command: "qmp_capabilities" | "stop" | "cont") => void;
  readonly end: Watcher["end"];
  paused: boolean;
  ended: boolean;
  /** What the disk held when the host last had room. */
  heldWithRoom: number;
}

const heldBytes = ({ fd }: Pick<Guest, "fd">) => fstatSync(fd).blocks * 512;

/**
 * Keep the guests on growing work disks from filling their host, over QEMU's control channel. They pause while the
 * host is short of space, so no guest's filesystem sees a failed write. QEMU also pauses a guest by itself when a
 * write finds no block at all. Before that, `reclaim` gives up what the host can fetch again. If five minutes bring no room, the guest that grew most since the host last had room
 * ends, which frees its whole disk, even if its QEMU never answered. The others get another five minutes before the next one ends.
 *
 * `freeBytes` reads the free space nobody else was promised, through any one of the open disks.
 */
export function growingSpace(floorBytes: number, freeBytes: (fd: number) => number, reclaim: () => Promise<void>) {
  const guests = new Set<Guest>();
  let timer: NodeJS.Timeout | undefined;
  let shortSince: number | undefined;
  let reclaiming = false;

  function check() {
    const current = [...guests].filter(guest => !guest.ended);
    if (!current.length) return;
    let free: number;
    // Without a reading nothing changes. QEMU still pauses a guest whose write finds no block.
    try { free = freeBytes(current[0]!.fd); } catch { return; }
    if (free >= floorBytes) for (const guest of current) guest.heldWithRoom = heldBytes(guest);
    else if (!reclaiming) {
      reclaiming = true;
      void reclaim().catch(() => {}).finally(() => { reclaiming = false; });
    }
    if (free < floorBytes / 2) for (const guest of current) if (!guest.paused) guest.send("stop");
    if (free >= floorBytes * 3 / 4 || (free >= floorBytes / 2 && !current.some(({ paused }) => paused))) {
      shortSince = undefined;
      for (const guest of current) if (guest.paused) guest.send("cont");
      return;
    }
    shortSince ??= performance.now();
    if (performance.now() - shortSince <= longestPauseMs) return;
    shortSince = undefined;
    const grown = current.map(guest => ({ guest, held: heldBytes(guest), grew: heldBytes(guest) - guest.heldWithRoom }));
    const { guest } = grown.sort((a, b) => b.grew - a.grew || b.held - a.held)[0]!;
    guest.ended = true;
    guest.end(new Error(`The host ended this guest because it had only ${Math.floor(free / 2 ** 20)} MiB of disk space left for five minutes and this guest had grown most`));
  }

  return {
    /** Watch a guest until the returned function is called, which must happen before its disk's file is closed. */
    watch(fd: number, channel: Duplex, { paused, end }: Watcher) {
      const guest: Guest = { fd, end, paused: false, ended: false, heldWithRoom: heldBytes({ fd }),
        send: execute => { channel.write(`${JSON.stringify({ execute })}\n`); } };
      channel.on("error", () => {}); // The VM's exit closes the channel.
      const lines = createInterface({ input: channel });
      lines.on("error", () => {}); // readline emits the channel's error once more.
      lines.on("line", line => {
        let message: unknown;
        try { message = JSON.parse(line); } catch { return; } // A killed QEMU leaves half a message.
        if (!isRecord(message)) return;
        if ("QMP" in message) guest.send("qmp_capabilities");
        if (message.event !== "STOP" && message.event !== "RESUME") return;
        guest.paused = message.event === "STOP";
        paused(guest.paused);
      });
      guests.add(guest);
      timer ??= setInterval(check, intervalMs);
      return () => {
        guests.delete(guest);
        if (guests.size) return;
        clearInterval(timer);
        timer = undefined;
        shortSince = undefined;
      };
    },
  };
}
