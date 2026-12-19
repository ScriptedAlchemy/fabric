import { open } from "node:fs/promises";
import { guestArchitecture } from "@fabric/contract";
import type { GuestArchitecture } from "@fabric/contract";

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
export async function rootArchiveArchitecture(archive: string, signal?: AbortSignal): Promise<GuestArchitecture | undefined> {
  await using file = await open(archive, "r");
  const header = Buffer.alloc(block), elf = Buffer.alloc(20);
  for (let offset = 0; ;) {
    signal?.throwIfAborted();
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
