import { execFile } from "node:child_process";
import { chmod, lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

function copyTree(source: string, destination: string, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const child = execFile("cp", ["-a", "--", source, destination], error => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(signal.reason);
      else if (error) reject(error);
      else resolve();
    });
    // Wait for cp to close before cleaning up the destination.
    const stop = () => { child.kill(); };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
}

async function permitRemoval(path: string): Promise<void> {
  if (!(await lstat(path).catch(() => undefined))?.isDirectory()) return;
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await permitRemoval(join(path, entry.name));
  }
}

/** Copy independently of the live tree. Keep its links and modes inside a provider-owned directory. */
export async function copyExportSnapshot(source: string, reserve: (directory: string) => () => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!(await lstat(source)).isDirectory() || source === parse(source).root) throw new TypeError("Export a workspace directory");
  const privateDir = await mkdtemp(join(await realpath(tmpdir()), "fabric-export-snapshot-"));
  const directory = join(privateDir, "tree");
  let unreserve: (() => void) | undefined;
  const close = async () => {
    try { await rm(privateDir, { recursive: true, force: true }); }
    catch {
      await permitRemoval(privateDir);
      await rm(privateDir, { recursive: true, force: true });
    }
    unreserve?.();
  };
  try {
    unreserve = reserve(privateDir);
    await copyTree(source, directory, signal);
    return { directory, close };
  } catch (error) {
    await close();
    throw error;
  }
}
