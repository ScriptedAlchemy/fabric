// Writes the tar archives the root tests unpack: ustar headers, with a pax header for a path over 100 bytes.
// Owners, modes, device numbers and link targets are whatever the entry says, so no test needs root.
const types = { file: "0", link: "1", symlink: "2", char: "3", dir: "5", fifo: "6", pax: "x" };

function header({ path, type = "file", mode = type === "dir" ? 0o755 : 0o644, uid = 0, gid = 0, size = 0, target = "", major = 0, minor = 0, uname = "" }) {
  const block = Buffer.alloc(512);
  const octal = (value, at, length) => block.write(value.toString(8).padStart(length - 1, "0"), at, "latin1");
  block.write(path, 0, 100, "latin1");
  octal(mode, 100, 8);
  octal(uid, 108, 8);
  octal(gid, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  block.write(types[type], 156, "latin1");
  block.write(target, 157, 100, "latin1");
  block.write("ustar\x0000", 257, "latin1");
  block.write(uname, 265, 32, "latin1");
  octal(major, 329, 8);
  octal(minor, 337, 8);
  block.fill(" ", 148, 156);
  block.write(block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return block;
}

const padded = data => Buffer.concat([data, Buffer.alloc((512 - data.length % 512) % 512)]);

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let length = body.length;
  while (String(length).length + body.length !== length) length = String(length).length + body.length;
  return Buffer.from(length + body, "latin1");
}

/** entries: { path, type, mode, uid, gid, data, target, major, minor, uname, pax }. A directory path ends without a slash. */
export function tar(entries) {
  const parts = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    const records = Object.entries({ ...(entry.path.length > 100 && { path: entry.path }), ...entry.pax });
    if (records.length) {
      const record = Buffer.concat(records.map(([key, value]) => paxRecord(key, value)));
      parts.push(header({ path: "PaxHeader", type: "pax", size: record.length }), padded(record));
    }
    parts.push(header({ ...entry, path: entry.path.slice(0, 100), size: data.length }), padded(data));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}
