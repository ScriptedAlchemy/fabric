import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function ambientTmpdir(t, prefix) {
  const directory = await mkdtemp(join(await access("/dev/shm").then(() => "/dev/shm", () => tmpdir()), prefix));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}
