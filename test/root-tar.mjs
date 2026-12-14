// Writes the tar archives the root tests unpack: ustar headers, with a pax header for a path over 100 bytes.
// Owners, modes, device numbers and link targets are whatever the entry says, so no test needs root.
const types = { file: "0", link: "1", symlink: "2", char: "3", dir: "5", fifo: "6", pax: "x" };

function header({ path, type = "file", mode = type === "dir" ? 0o755 : 0o644, uid = 0, gid = 0, size = 0, target = "", major = 0, minor = 0, uname = "", mtime = 0 }) {
  const block = Buffer.alloc(512);
  const octal = (value, at, length) => block.write(value.toString(8).padStart(length - 1, "0"), at, "latin1");
  block.write(path, 0, 100, "latin1");
  octal(mode, 100, 8);
  octal(uid, 108, 8);
  octal(gid, 116, 8);
  octal(size, 124, 12);
  octal(mtime, 136, 12);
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

/** The bytes of one regular file in a newc cpio archive, such as the native image's unpacked initramfs. */
export function cpioFile(archive, wanted) {
  for (let offset = 0; offset < archive.length;) {
    const field = index => Number.parseInt(archive.toString("ascii", offset + 6 + index * 8, offset + 14 + index * 8), 16);
    const nameEnd = offset + 110 + field(11);
    const name = archive.toString("utf8", offset + 110, nameEnd - 1);
    const data = Math.ceil(nameEnd / 4) * 4;
    if (name === wanted) return archive.subarray(data, data + field(6));
    if (name === "TRAILER!!!") break;
    offset = data + Math.ceil(field(6) / 4) * 4;
  }
  throw new Error(`no ${wanted} in the cpio archive`);
}

// dash rejects `exec --`. This stands in for it, so a run that wraps its command that way fails in this root.
const dashLikeShell = `#!/bin/busybox sh
case "$*" in *'exec -- '*) echo 'sh: 1: exec: --: not found' >&2; exit 127;; esac
exec /bin/busybox sh "$@"
`;

/**
 * A small root filesystem around a static BusyBox: three users, a home and a work directory owned by
 * one of them, a command on the usual PATH but not in /bin, and the empty /etc/hosts a container export has.
 */
export function busyboxRoot(busybox, extra = [], home = { type: "dir", mode: 0o700 }) {
  const applets = ["cat", "cut", "env", "grep", "id", "ls", "nproc", "rm", "sleep", "stat", "touch"];
  return tar([
    { path: "bin", type: "dir" },
    { path: "bin/busybox", mode: 0o755, data: busybox },
    { path: "bin/sh", mode: 0o755, data: dashLikeShell },
    ...applets.map(applet => ({ path: `bin/${applet}`, type: "symlink", mode: 0o777, target: "busybox" })),
    { path: "etc", type: "dir" },
    { path: "etc/passwd", data: "root:x:0:0:root:/root:/bin/sh\ndev:x:1000:1000:Dev:/home/dev:/bin/sh\nodd:x:1001:2002::/srv/odd:/bin/sh\n" },
    { path: "etc/os-release", data: "ID=fabric-test-root\n" },
    { path: "etc/hosts" },
    { path: "root", ...home },
    { path: "home", type: "dir" },
    { path: "home/dev", type: "dir", uid: 1000, gid: 1000 },
    { path: "work", type: "dir", uid: 1000, gid: 1000 },
    { path: "tmp", type: "dir", mode: 0o1777 },
    { path: "usr", type: "dir" },
    { path: "usr/local", type: "dir" },
    { path: "usr/local/bin", type: "dir" },
    { path: "usr/local/bin/tool", mode: 0o755, data: "#!/bin/sh\necho tool ran\n" },
    ...extra,
  ]);
}
