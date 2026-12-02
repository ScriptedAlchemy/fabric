import { once } from "node:events";
import { dlclose, dlopen, toBuffer } from "node:ffi";
import { fstatSync, writeSync } from "node:fs";
import { arch, argv, platform, stdin } from "node:process";

if (!["darwin", "linux"].includes(platform) || !["arm64", "x64"].includes(arch)) {
  throw new Error("This demo uses the 64-bit macOS and Linux POSIX ABI");
}

const name = argv[2];
if (!name || !/^[a-zA-Z0-9_]+$/.test(name)) {
  throw new Error("Expected a POSIX shared-memory name");
}

const byteLength = 4 * Uint32Array.BYTES_PER_ELEMENT;
const openReadWrite = 2;
const protectReadWrite = 3;
const mapShared = 1;
const mapFailed = BigInt.asUintN(64, -1n);
const { lib, functions: { shm_open, mmap, munmap, close } } = dlopen(null, {
  shm_open: { arguments: ["pointer", "int32"], return: "int32" },
  mmap: {
    arguments: ["pointer", "uint64", "int32", "int32", "int32", "int64"],
    return: "pointer",
  },
  munmap: { arguments: ["pointer", "uint64"], return: "int32" },
  close: { arguments: ["int32"], return: "int32" },
});

try {
  const fd = shm_open(Buffer.from(`/${name}\0`), openReadWrite);
  if (fd < 0) throw new Error("Could not open the shared-memory region");

  try {
    if (fstatSync(fd).size < byteLength) throw new Error("Shared-memory region is too small");

    const address = mmap(0n, BigInt(byteLength), protectReadWrite, mapShared, fd, 0n);
    if (address === mapFailed) throw new Error("Could not map the shared-memory region");

    try {
      const pages = toBuffer(address, byteLength, false);
      const ready = once(stdin, "data");
      writeSync(1, "R");
      const [signal] = await ready;
      stdin.pause();
      if (signal.length !== 1 || signal[0] !== 0x47) {
        throw new Error("Python did not signal that the values are ready");
      }

      for (const offset of [0, Uint32Array.BYTES_PER_ELEMENT]) {
        pages.writeUInt32LE(pages.readUInt32LE(offset) * 2, offset);
      }
    } finally {
      munmap(address, BigInt(byteLength));
    }
  } finally {
    close(fd);
  }
} finally {
  dlclose(lib);
}
