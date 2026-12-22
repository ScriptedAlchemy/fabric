import { mkdtemp, readFile } from "node:fs/promises";
import { Socket } from "node:net";
import { join } from "node:path";
import { createApplicationLoader, createLocalApplicationHost } from "@fabric/application";
import { serveGuestApplicationHost } from "@fabric/application/guest-host";
import { untilAbort } from "@fabric/client/abort";
import { createReleaseHost } from "@fabric/client/release/remotes";
import { parsePins, verifiedManifest, type ReleaseFileSource, type ReleasePin } from "@fabric/client/release/cache";

const [directory, workspace, encodedPins, scratch = "/span-local"] = process.argv.slice(2);
if (!directory || !workspace || !encodedPins) throw new Error("Missing guest application host configuration.");
const input = new Socket({ fd: 3, readable: true, writable: false });
const output = new Socket({ fd: 4, readable: false, writable: true });

const pins = parsePins(JSON.parse(encodedPins));
const cache = await mkdtemp(join(scratch, "fabric-application-")).catch((error: unknown) => {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  return mkdtemp("/dev/shm/fabric-application-");
});

const adopt = async (pin: ReleasePin) => {
  const source: ReleaseFileSource = { digest: pin.artifactManifest,
    read: (path, _bytes, signal) => readFile(join(directory, pin.artifactManifest, path), { signal }) };
  // The gate checks every expose at adoption. Two pins can name different versions of
  // the same capability, so scope the contract table to the verified release.
  const { manifest } = await verifiedManifest(source, { pins: [pin] });
  const contracts = Object.fromEntries(Object.entries(manifest.capabilities).map(([name, entry]) => [name, entry!.contract]));
  const { gate } = createReleaseHost({ cache, pins: [pin], contracts });
  await gate.adopt(source);
  return createApplicationLoader(gate);
};

const adopted = new Map<string, ReturnType<typeof adopt>>();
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
      adopting = adopt(pin);
      adopted.set(pin.artifactManifest, adopting);
      void adopting.catch(() => adopted.delete(pin.artifactManifest));
    }
    const load = await untilAbort(() => adopting, context.signal);
    return load(request, context);
  },
});
await serveGuestApplicationHost(host, input, output);
