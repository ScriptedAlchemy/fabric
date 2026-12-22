import type { FileHandle } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import type { GuestRoot } from "@fabric/contract";
import { flattenLayers } from "./image-layers.ts";
import type { FlatImage } from "./image-layers.ts";
import type { MergeRequest } from "./image-merge.ts";
import { RootArchiveError } from "./root-image.ts";

export type MergeReply = { refused: string } | { flat: Pick<FlatImage, "archiveBytes" | "imageBytes"> } | { root: GuestRoot };

// The thread that started this one ends it to cancel, so nothing here listens for a signal.
if (parentPort) {
  const port = parentPort, { signal } = new AbortController();
  const reply = (message: MergeReply) => port.postMessage(message);
  try {
    const { layers, ...options }: MergeRequest = workerData;
    const output = new Promise<FileHandle>(resolve => port.once("message", resolve));
    const flat = await flattenLayers(layers, { ...options, signal });
    reply({ flat: { archiveBytes: flat.archiveBytes, imageBytes: flat.imageBytes } });
    const file = await output;
    let root;
    try { root = await flat.write(file, signal); }
    finally { await file.close(); }
    reply({ root });
  } catch (error) {
    // An error loses its class on the way to another thread. Any other failure ends this one and arrives as it is.
    if (!(error instanceof RootArchiveError)) throw error;
    reply({ refused: error.message });
  } finally { port.close(); }
}
