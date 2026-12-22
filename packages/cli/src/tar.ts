const block = 512;
export const zeros = Buffer.alloc(2 * block);
export type Owner = { uid: number; gid: number };

function tarHeader(path: Buffer, type: string, mode: number, size: number, owner: Owner, target?: Buffer) {
  const header = Buffer.alloc(block);
  function octal(value: number, offset: number, width: number) {
    const digits = value.toString(8);
    if (digits.length < width) header.write(digits.padStart(width - 1, "0"), offset, "ascii");
    else {
      header.writeBigUInt64BE(BigInt(value), offset + width - 8);
      header[offset]! |= 0x80;
    }
  }
  path.copy(header, 0, 0, 100);
  octal(mode, 100, 8);
  octal(owner.uid, 108, 8);
  octal(owner.gid, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  header.write(type, 156, "ascii");
  target?.copy(header, 157, 0, 100);
  header.write("ustar\x0000", 257, "ascii");
  header.fill(32, 148, 156);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return header;
}

export function padding(size: number) {
  return zeros.subarray(0, (block - size % block) % block);
}

export function* tarEntry(name: string, type: string, mode: number, size: number, owner: Owner, link?: Buffer) {
  const path = Buffer.from(name);
  // BusyBox reads GNU long names and link targets. The payload includes a terminating NUL.
  for (const [field, kind] of [[link, "K"], [path, "L"]] as const) {
    if (!field || field.length <= 100) continue;
    yield tarHeader(Buffer.from("././@LongLink"), kind, 0, field.length + 1, owner);
    yield field;
    yield zeros.subarray(0, 1);
    yield padding(field.length + 1);
  }
  yield tarHeader(path, type, mode, size, owner, link);
}
