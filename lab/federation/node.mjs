import { createRequire } from "node:module";
import { resolve } from "node:path";
import { loadNodeRemote, nodeRemotes } from "../../federation/node.mjs";

export { bootNodeMachine, loadNodeRemote, nodeRemotes } from "../../federation/node.mjs";

const require = createRequire(import.meta.url);

export function joinNodeMachine(manifestUrl, { control, paging, attach, maxMemoryMiB, ...fabric }) {
  return loadNodeRemote(manifestUrl, "machine").then(machine => machine.join({
    fabric: { ...fabric, attach, maxMemoryMiB, transport: { kind: "sockets", control, paging } },
  }));
}

export function openMetalPageCodec(manifestUrl, nativeAddonPath) {
  return loadNodeRemote(manifestUrl, "memory").then(async memory => {
    if (!nativeAddonPath) return memory.openMetalCodec();
    const { readTextAsset } = await import("../../federation/fabric/assets.mjs");
    const source = await readTextAsset("metal-page-codec.metal", new URL(".", manifestUrl));
    return require(resolve(nativeAddonPath)).openSource(source);
  });
}
