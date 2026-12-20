import { fork } from "node:child_process";
import { addAbortListener } from "node:events";
import { open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { guestArchitecture } from "@fabric/contract";
import type { GuestArchitecture, GuestRoot } from "@fabric/contract";
import { RootArchiveError, type cachedRootSource } from "@fabric/guest/root-image";
import { mainModule } from "./build-dir.ts";

const block = 512;
const machines = new Map<number, GuestArchitecture>([[183, guestArchitecture("arm64")], [62, guestArchitecture("amd64")]]);

function octal(header: Buffer, start: number, length: number) {
  if (header[start]! & 0x80) return Number(header.readBigUInt64BE(start + length - 8));
  return parseInt(header.toString("ascii", start, start + length).replace(/\0.*$/s, "").trim() || "0", 8);
}

/**
 * The instruction set of a root archive's programs: that of its first executable ELF file, or undefined when it has
 * none. It reads headers and skips file contents, so it stops early in a large root.
 */
export async function rootArchiveArchitecture(archive: string): Promise<GuestArchitecture | undefined> {
  await using file = await open(archive, "r");
  const header = Buffer.alloc(block), elf = Buffer.alloc(20);
  for (let offset = 0; ;) {
    if ((await file.read(header, 0, block, offset)).bytesRead < block || header.every(byte => byte === 0)) return;
    const size = octal(header, 124, 12), type = String.fromCharCode(header[156] || 0x30);
    const executable = (octal(header, 100, 8) & 0o111) !== 0;
    if ((type === "0" || type === "7") && executable && size >= elf.length) {
      await file.read(elf, 0, elf.length, offset + block);
      if (elf.readUInt32BE(0) === 0x7f454c46) {
        const machine = machines.get(elf[5] === 2 ? elf.readUInt16BE(18) : elf.readUInt16LE(18));
        if (machine) return machine;
      }
    }
    if (!Number.isSafeInteger(size) || size < 0) return;
    offset += block + ("123456".includes(type) ? 0 : Math.ceil(size / block) * block);
  }
}

type RootHeader = { architecture?: GuestArchitecture; bytes?: number };

export type CachedRoot = NonNullable<Awaited<ReturnType<typeof cachedRootSource>>>;
type CacheLookup = { cacheDir: string };

export function readLocalRoot(path: string, deadline: number, signal: AbortSignal): Promise<RootHeader>;
export function readLocalRoot(path: string, deadline: number, signal: AbortSignal, digestDir: string): Promise<GuestRoot>;
export function readLocalRoot(path: string, deadline: number, signal: AbortSignal, cache: CacheLookup): Promise<CachedRoot | undefined>;
export async function readLocalRoot(path: string, deadline: number, signal: AbortSignal, lookup?: string | CacheLookup) {
  signal.throwIfAborted();
  const remaining = Math.ceil(deadline - performance.now());
  const timeout = new Error(`Admission deadline elapsed reading local --root ${path}. No guest was submitted. Check the archive and its filesystem.`);
  if (remaining <= 0) throw timeout;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
  const args = [resolve(path)];
  if (typeof lookup === "string") args.push(resolve(lookup));
  else if (lookup) args.push(resolve(lookup.cacheDir), "cache");
  // A stalled filesystem can keep a libuv worker blocked after cancellation. The CLI can abandon a child process.
  const reader = fork(join(dirname(mainModule), "../src/root-reader.js"), args, {
    cwd: dirname(mainModule), execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const reply = Promise.withResolvers<RootHeader | GuestRoot | CachedRoot | undefined>();
  reader.once("error", reply.reject);
  reader.once("exit", code => reply.reject(new Error(`Local --root reader exited before reporting a result (${code}).`)));
  reader.once("message", (message: RootHeader & { root?: GuestRoot; cached?: Omit<CachedRoot, typeof Symbol.asyncDispose>; error?: string }) => {
    if (typeof lookup === "object") {
      if (!message.cached) return reply.resolve(undefined);
      // The child owns the pin. Its PID must stay live until all transfers finish.
      const released = new Promise<number | null>(resolve => reader.once("exit", resolve));
      reply.resolve({ ...message.cached, async [Symbol.asyncDispose]() {
        if (reader.connected) reader.disconnect();
        if (await released !== 0) throw new Error("The local root reader could not release its cached image.");
      } });
    } else if (!lookup) reply.resolve(message.error ? {} : message);
    else if (message.root) reply.resolve(message.root);
    else reply.reject(new RootArchiveError(message.error ?? "Cannot inspect the local root archive"));
  });
  using abort = addAbortListener(stop, () => {
    reply.reject(signal.aborted ? signal.reason : timeout);
    reader.kill("SIGKILL");
    if (reader.connected) reader.disconnect();
    reader.unref();
  });
  return await reply.promise;
}
