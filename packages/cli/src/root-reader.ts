import { stat } from "node:fs/promises";
import { rootArchiveArchitecture } from "./root-architecture.ts";

const [, , archive, digestDir] = process.argv;
if (!process.send || !archive) throw new Error("Expected a local root inspection request");
try {
  if (digestDir) {
    const { inspectRootArchive } = await import("@fabric/guest/root-image");
    process.send({ root: await inspectRootArchive(archive, undefined, digestDir) });
  } else {
    const info = await stat(archive);
    const architecture = info.isFile() ? await rootArchiveArchitecture(archive) : undefined;
    process.send({ architecture, bytes: info.size });
  }
} catch (error) {
  process.send({ error: error instanceof Error ? error.message : String(error) });
}
