import { Console } from "node:console";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createApplicationLoader, createLocalApplicationHost } from "@fabric/application";
import { serveGuestApplicationHost } from "@fabric/application/guest-host";
import { untilAbort } from "@fabric/client/abort";
import { createReleaseHost } from "@fabric/client/release/remotes";
import { parsePins, type CachedRelease } from "@fabric/client/release/cache";

const [directory, workspace, encodedPins] = process.argv.slice(2);
if (!directory || !workspace || !encodedPins) throw new Error("Missing guest application host configuration.");
globalThis.console = new Console(process.stderr);

const pins = parsePins(JSON.parse(encodedPins));
const cache = await mkdtemp("/span-local/fabric-application-").catch((error: unknown) => {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  return mkdtemp("/dev/shm/fabric-application-");
});
const { gate } = createReleaseHost({ cache, pins });
const load = createApplicationLoader(gate);
const adopted = new Map<string, Promise<CachedRelease>>();
const host = createLocalApplicationHost({
  id: "span-session",
  resources: { workspace },
  async load(request, context) {
    const pin = pins.find(pin => pin.artifactManifest === request.release);
    if (!pin) throw new Error("Guest application release is not pinned.");
    let adopting = adopted.get(pin.artifactManifest);
    if (!adopting) {
      // Adoption only verifies and caches bytes. A cancelled service open does not cancel another
      // service's adoption of the same release. The host process owns the cache.
      adopting = gate.adopt({ digest: pin.artifactManifest,
        read: (path, _bytes, signal) => readFile(join(directory, pin.artifactManifest, path), { signal }) });
      adopted.set(pin.artifactManifest, adopting);
      void adopting.catch(() => adopted.delete(pin.artifactManifest));
    }
    await untilAbort(() => adopting, context.signal);
    return load(request, context);
  },
});
await serveGuestApplicationHost(host);
