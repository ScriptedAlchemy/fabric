import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const [archivePath, kwboxPath] = process.argv.slice(2);
const stored = readFileSync(archivePath);
const compressed = stored[0] === 0x1f && stored[1] === 0x8b;
const archive = compressed ? gunzipSync(stored) : stored;
const entryName = "kw/layer/usr/bin/kwbox";
const headerBytes = 110;
const align = (offset) => Math.ceil(offset / 4) * 4;
let updated;

for (let offset = 0; offset + headerBytes <= archive.length;) {
  const header = archive.subarray(offset, offset + headerBytes);
  if (header.toString("ascii", 0, 6) !== "070701") throw new Error("Expected a newc initramfs");
  const number = (field) => {
    const hex = header.toString("ascii", 6 + field * 8, 14 + field * 8);
    if (!/^[\da-f]{8}$/i.test(hex)) throw new Error("Invalid newc header");
    return parseInt(hex, 16);
  };
  const nameEnd = offset + headerBytes + number(11);
  const dataStart = align(nameEnd);
  const next = align(dataStart + number(6));
  if (nameEnd <= offset + headerBytes || next > archive.length) throw new Error("Truncated initramfs entry");
  const name = archive.toString("utf8", offset + headerBytes, nameEnd - 1);
  if (name === "TRAILER!!!") break;
  if (name === entryName) {
    if (updated || (number(1) & 0xf000) !== 0x8000 || number(4) !== 1) {
      throw new Error("Expected a single regular kwbox file");
    }
    const kwbox = readFileSync(kwboxPath);
    const prefix = Buffer.from(archive.subarray(0, dataStart));
    prefix.write(kwbox.length.toString(16).padStart(8, "0"), offset + 54, "ascii");
    updated = Buffer.concat([prefix, kwbox, Buffer.alloc(align(kwbox.length) - kwbox.length), archive.subarray(next)]);
  }
  offset = next;
}

if (!updated) throw new Error(`No ${entryName} in the published initramfs`);
const stage = mkdtempSync(join(dirname(archivePath), ".kwbox-"));
try {
  const staged = join(stage, "initrd");
  writeFileSync(staged, compressed ? gzipSync(updated, { level: 9 }) : updated);
  renameSync(staged, archivePath);
} finally {
  rmSync(stage, { recursive: true });
}
