import { mkdtemp, readdir, statfs } from "node:fs/promises";
import { join } from "node:path";
import { requireDisk } from "@fabric/guest/disk-backing";
import { alive } from "@fabric/guest/work-disk";
import { removeTree } from "./export-snapshot.ts";
import { privateDirectory } from "./provider-identity.ts";

/**
 * Where the stores of a machine directory build what they publish by rename. Each piece of work has a directory named by
 * its process in `checkouts`, on the same filesystem as the stores, and stops when the disk falls below its floor.
 */
export function machineScratch(machine: string, floorBytes: number, what: string, full: (message: string) => Error, stores: readonly string[]) {
  const scratch = join(machine, "checkouts");
  let opened: Promise<void> | undefined;

  async function open() {
    for (const directory of [machine, scratch, ...stores]) await privateDirectory(directory);
    await requireDisk(machine, "Job sources and caches");
    for (const name of await readdir(scratch)) {
      const pid = /^([1-9]\d{0,9})-[A-Za-z0-9]{6}$/.exec(name)?.[1];
      if (pid && !alive(Number(pid))) await removeTree(join(scratch, name));
    }
  }

  // A failed open is tried again, because a volume can come back.
  const ready = () => opened ??= open().catch(error => { opened = undefined; throw error; });

  /** Run in a new directory that is removed afterwards, unless `keep` is set and there is a result. */
  async function work<T>(signal: AbortSignal, run: (directory: string, signal: AbortSignal) => Promise<T>, keep = false): Promise<T> {
    await ready();
    const directory = await mkdtemp(join(scratch, `${process.pid}-`));
    let kept = false;
    try {
      using room = await watchRoom(machine, floorBytes, signal,
        () => full(`This machine keeps ${Math.round(floorBytes / 2 ** 30)} GiB of its disk free, which leaves no room for ${what}.`));
      try {
        const result = await run(directory, room.signal);
        kept = keep && result !== undefined;
        return result;
      } catch (error) {
        room.signal.throwIfAborted();
        throw error;
      }
    } finally { if (!kept) await removeTree(directory); }
  }

  return { ready, work };
}

/** Abort the work when the disk falls below its floor. Nobody knows a commit's or a cache's size before it is written. */
async function watchRoom(directory: string, floorBytes: number, signal: AbortSignal, full: () => Error) {
  const low = new AbortController();
  const check = async () => {
    const { bavail, bsize } = await statfs(directory);
    if (bavail * bsize < floorBytes) low.abort(full());
  };
  await check();
  const timer = setInterval(() => { check().catch(error => low.abort(error)); }, 250);
  return { signal: AbortSignal.any([signal, low.signal]), [Symbol.dispose]() { clearInterval(timer); } };
}
