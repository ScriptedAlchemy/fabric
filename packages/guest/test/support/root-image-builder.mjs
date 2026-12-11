import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";

// Only the VM builder is substituted. The root module still scans the real tar, sizes a sparse
// image, syncs it, writes its manifest, publishes it and manages the real cache and lease links.
export async function runNativeJob(_command, _args, { disks }) {
  const archive = disks.find(disk => disk.serial === "fabric-archive");
  const image = disks.find(disk => disk.serial === "fabric-image");
  const stamp = createHash("sha256").update(await readFile(archive.host)).digest();
  await using file = await open(image.host, "r+");
  await file.write(stamp, 0, stamp.length, 0);
  return { exitCode: 0, signal: null, stderr: Buffer.alloc(0), receipt: { architecture: "fixture" }, imageDigest: "d".repeat(64) };
}
