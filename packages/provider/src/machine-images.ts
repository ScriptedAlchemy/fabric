import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseSha256 } from "@fabric/contract";
import type { Sha256 } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import { processStart } from "@fabric/guest/process-start";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";

/** Keeps an image on disk until it is disposed, whoever removes the image's name meanwhile. */
export interface ImagePin extends Disposable { readonly path: string }

function unlink(path: string) {
  try { unlinkSync(path); }
  catch (error) { if (field(error, "code") !== "ENOENT") throw error; }
}

/** When a process started, short enough for a file name. Its number alone may belong to another process by now. */
export function startOf(pid: number) {
  const start = processStart(pid);
  return start === undefined ? "unknown" : createHash("sha256").update(start).digest("hex").slice(0, 16);
}

export function processEnded(pid: number, started: string) {
  try { process.kill(pid, 0); }
  catch (error) { if (field(error, "code") === "ESRCH") return true; }
  const now = startOf(pid);
  return now !== started && now !== "unknown" && started !== "unknown";
}

const pinName = /^[a-f0-9]{64}\.(\d+)\.([a-f0-9]{16}|unknown)\.[a-f0-9-]{36}\.pin$/;

/**
 * The root images that providers fetched by digest, one file for each on a machine. A provider whose jobs use an image
 * holds one pin, one more hard link that names its process, so the link count says which images are idle to every
 * provider, and any of them may remove an idle one. A pin whose process died is removed. Only a complete, synced image
 * gets a name here, and no member can send one: an uploaded root lives in its provider's own store.
 */
export function openMachineImages(directory: string) {
  const path = (digest: Sha256) => join(directory, digest);
  function names() {
    try { return readdirSync(directory); }
    catch (error) {
      if (field(error, "code") === "ENOENT") return [];
      throw error;
    }
  }

  function image(digest: Sha256) {
    const info = lstatSync(path(digest), { throwIfNoEntry: false });
    if (info?.isFile() && info.size > 0 && (!process.getuid || info.uid === process.getuid())) return info;
  }

  function releaseDeadPins() {
    const ended = new Map<string, boolean>();
    for (const name of names()) {
      const [, pid, started] = pinName.exec(name) ?? [];
      if (!pid || !started) continue;
      // One provider can hold many images, and asking about a process costs a command on a Mac.
      const owner = `${pid}.${started}`;
      if (!ended.has(owner)) ended.set(owner, processEnded(Number(pid), started));
      if (ended.get(owner)) unlink(join(directory, name));
    }
  }
  /** This provider's pins. All its jobs on an image share one, because a file can have only so many links. */
  const pins = new Map<Sha256, { path: string; users: number }>();
  /** This provider's pin on an image, unless someone deleted its file. */
  function holding(digest: Sha256) {
    const held = pins.get(digest);
    if (held && lstatSync(held.path, { throwIfNoEntry: false })) return held;
  }
  releaseDeadPins();

  function list() {
    return names().flatMap(name => {
      const digest = parseSha256(name);
      const info = digest.ok ? image(digest.value) : undefined;
      return digest.ok && info ? [{ digest: digest.value, bytes: info.size, allocated: info.blocks * 512, idle: info.nlink === 1, used: info.mtimeMs }] : [];
    });
  }

  return {
    list,
    /** Whether a job can use an image. One that a job of this provider holds stays usable after its name went. */
    has: (digest: Sha256) => (holding(digest) ?? image(digest)) !== undefined,
    pin(digest: Sha256): ImagePin | undefined {
      let held = holding(digest);
      if (!held) {
        if (!image(digest)) return;
        held = { path: join(directory, `${digest}.${process.pid}.${startOf(process.pid)}.${randomUUID()}.pin`), users: 0 };
        try { linkSync(path(digest), held.path); }
        catch (error) {
          if (field(error, "code") === "ENOENT") return;
          throw error;
        }
        pins.set(digest, held);
      }
      const pin = held, now = new Date();
      utimesSync(pin.path, now, now);
      pin.users++;
      let released = false;
      return { path: pin.path, [Symbol.dispose]() {
        if (released) return;
        released = true;
        if (--pin.users) return;
        if (pins.get(digest) === pin) pins.delete(digest);
        unlink(pin.path);
      } };
    },
    /** The turn to prepare an image. Its file lock ends with the process that holds it. */
    async turn(digest: Sha256, signal: AbortSignal) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      for (;;) {
        signal.throwIfAborted();
        const lock = await tryRootBuildLock(path(digest) + ".lock");
        if (lock) return lock;
        await sleep(200, undefined, { signal });
      }
    },
    /** Give a complete, synced file on this filesystem its name. The caller holds the image's turn. */
    publish(digest: Sha256, file: string) { renameSync(file, path(digest)); },
    /** Remove idle images, those unused for longest first, until `enough`. Returns the bytes they held. */
    reclaim(enough: () => boolean) {
      let reclaimed = 0;
      if (enough()) return reclaimed;
      releaseDeadPins();
      for (const { digest, allocated, idle } of list().sort((a, b) => a.used - b.used)) {
        if (enough()) break;
        if (!idle) continue;
        // A pin taken since the listing keeps the file. Only the name goes then.
        unlink(path(digest));
        reclaimed += allocated;
      }
      return reclaimed;
    },
  };
}
