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

/** Remove a file that another process may have removed already. */
export function unlink(path: string) {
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

/** Says whether the process a name tells of has ended. It asks once for each, because that costs a command on a Mac. */
function endedOwners() {
  const ended = new Map<string, boolean>();
  return (pid: string, started: string) => {
    const owner = `${pid}.${started}`;
    let answer = ended.get(owner);
    if (answer === undefined) ended.set(owner, answer = processEnded(Number(pid), started));
    return answer;
  };
}

/** The names in a directory that exists only once something was stored. */
export function readNames(directory: string) {
  try { return readdirSync(directory); }
  catch (error) {
    if (field(error, "code") === "ENOENT") return [];
    throw error;
  }
}

/** A file that nothing uses now. `leftover` marks what an ended process left, which nobody will ever use. */
export interface IdleFile {
  readonly path: string;
  readonly bytes: number;
  readonly used: number;
  readonly leftover: boolean;
  /** Checks again, then removes it. False when it changed or is in use now. */
  remove(): boolean;
}

/** The images in a directory that no job of any provider holds, without changing anything. */
export function idleImages(directory: string): IdleFile[] {
  const scan = () => {
    const files = new Map<bigint, { name?: string; pins: string[]; links: bigint; bytes: number; used: number; held: boolean }>();
    const ended = endedOwners();
    for (const name of readNames(directory)) {
      const [, pid, started] = pinName.exec(name) ?? [];
      if (!pid && !parseSha256(name).ok) continue;
      const info = lstatSync(join(directory, name), { bigint: true, throwIfNoEntry: false });
      if (!info?.isFile() || process.getuid && info.uid !== BigInt(process.getuid())) continue;
      const file = files.get(info.ino) ?? { pins: [], links: info.nlink, bytes: Number(info.blocks) * 512, used: Number(info.mtimeMs), held: false };
      files.set(info.ino, file);
      if (!pid) file.name = name;
      else {
        file.pins.push(name);
        file.held ||= !ended(pid, started!);
      }
    }
    // A link that is not named here belongs to someone who may still read the file.
    for (const [inode, { name, pins, links, held }] of files) {
      if (held || links !== BigInt(pins.length + Number(name !== undefined))) files.delete(inode);
    }
    return files;
  };
  return [...scan()].map(([inode, { name, pins, bytes, used }]) => ({
    path: join(directory, name ?? pins[0]!), bytes, used, leftover: name === undefined,
    remove() {
      const now = scan().get(inode);
      if (!now || now.used !== used) return false;
      // The name goes last. A job that takes a pin meanwhile keeps the file, and only the name goes.
      for (const link of [...now.pins, ...now.name === undefined ? [] : [now.name]]) unlink(join(directory, link));
      return true;
    },
  }));
}

/**
 * The root images that providers fetched by digest, one file for each on a machine. A provider whose jobs use an image
 * holds one pin, one more hard link that names its process, so the link count says which images are idle to every
 * provider, and any of them may remove an idle one. A pin whose process died is removed. Only a complete, synced image
 * gets a name here, and no member can send one: an uploaded root lives in its provider's own store.
 */
export function openMachineImages(directory: string) {
  const path = (digest: Sha256) => join(directory, digest);
  const names = () => readNames(directory);

  function image(digest: Sha256) {
    const info = lstatSync(path(digest), { throwIfNoEntry: false });
    if (info?.isFile() && info.size > 0 && (!process.getuid || info.uid === process.getuid())) return info;
  }

  function releaseDeadPins() {
    const ended = endedOwners();
    for (const name of names()) {
      const [, pid, started] = pinName.exec(name) ?? [];
      if (pid && started && ended(pid, started)) unlink(join(directory, name));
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

  /** A hold on an image, or on `file`, which is about to become one. */
  function pin(digest: Sha256, file?: string): ImagePin | undefined {
    let held = holding(digest);
    if (!held) {
      if (file === undefined && !image(digest)) return;
      held = { path: join(directory, `${digest}.${process.pid}.${startOf(process.pid)}.${randomUUID()}.pin`), users: 0 };
      try { linkSync(file ?? path(digest), held.path); }
      catch (error) {
        if (file === undefined && field(error, "code") === "ENOENT") return;
        throw error;
      }
      pins.set(digest, held);
    }
    const current = held;
    const touch = () => {
      const now = new Date();
      utimesSync(current.path, now, now);
    };
    touch();
    current.users++;
    let released = false;
    return { path: current.path, [Symbol.dispose]() {
      if (released) return;
      released = true;
      if (--current.users) return;
      if (pins.get(digest) === current) pins.delete(digest);
      // A job can run for weeks. Its image was in use until now.
      try { touch(); }
      catch (error) { if (field(error, "code") !== "ENOENT") throw error; }
      unlink(current.path);
    } };
  }

  return {
    list, pin: (digest: Sha256) => pin(digest),
    /** Whether a job can use an image. One that a job of this provider holds stays usable after its name went. */
    has: (digest: Sha256) => (holding(digest) ?? image(digest)) !== undefined,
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
    /**
     * Give a complete, synced file on this filesystem its name. The caller holds the image's turn. The hold comes first,
     * so no other provider ever sees the image idle before its job has started.
     */
    publish(digest: Sha256, file: string): ImagePin {
      const held = pin(digest, file)!;
      renameSync(file, path(digest));
      return held;
    },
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
