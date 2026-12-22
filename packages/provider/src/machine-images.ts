import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseSha256 } from "@fabric/contract";
import type { Sha256 } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";

/** Keeps an image on disk until it is disposed, whoever removes the image's name meanwhile. */
export interface ImagePin extends Disposable { readonly path: string }

function unlink(path: string) {
  try { unlinkSync(path); }
  catch (error) { if (field(error, "code") !== "ENOENT") throw error; }
}

function processEnded(pid: number) {
  try { process.kill(pid, 0); }
  catch (error) { return field(error, "code") === "ESRCH"; }
  return false;
}

const pinName = /^[a-f0-9]{64}\.(\d+)\.[a-f0-9-]{36}\.pin$/;

/**
 * The root images that providers fetched by digest, one file for each on a machine. A job holds a pin, one more hard
 * link that names its provider's process, so the link count says which images are idle to every provider, and any of
 * them may remove an idle one. A pin whose process died is removed. Only a complete, synced image gets a name here,
 * and no member can send one: an uploaded root lives in its provider's own store.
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
    for (const name of names()) {
      const owner = pinName.exec(name)?.[1];
      if (owner && processEnded(Number(owner))) unlink(join(directory, name));
    }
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
    has: (digest: Sha256) => image(digest) !== undefined,
    pin(digest: Sha256): ImagePin | undefined {
      if (!image(digest)) return;
      const pinned = join(directory, `${digest}.${process.pid}.${randomUUID()}.pin`);
      try { linkSync(path(digest), pinned); }
      catch (error) {
        if (field(error, "code") === "ENOENT") return;
        throw error;
      }
      const now = new Date();
      utimesSync(pinned, now, now);
      return { path: pinned, [Symbol.dispose]: () => unlink(pinned) };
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
