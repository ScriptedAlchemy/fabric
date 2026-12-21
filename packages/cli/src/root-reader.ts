import { once } from "node:events";
import { stat } from "node:fs/promises";
import { errorMessage } from "@fabric/contract/wire";
import { rootArchiveArchitecture } from "./root-architecture.ts";

const [, , archive, directory, mode] = process.argv;
if (!process.send || !archive) throw new Error("Expected a local root inspection request");
if (mode === "cache" && directory) {
  const { cachedRootSource } = await import("@fabric/guest/root-image");
  await using cached = await cachedRootSource(archive, directory).catch(() => undefined);
  if (process.connected) {
    process.send({ cached });
    if (cached) await once(process, "disconnect");
  }
} else try {
  if (directory) {
    const { inspectRootArchive } = await import("@fabric/guest/root-image");
    process.send({ root: await inspectRootArchive(archive, undefined, directory) });
  } else {
    const info = await stat(archive);
    const architecture = info.isFile() ? await rootArchiveArchitecture(archive) : undefined;
    process.send({ architecture, bytes: info.size });
  }
} catch (error) {
  process.send({ error: errorMessage(error) });
}
