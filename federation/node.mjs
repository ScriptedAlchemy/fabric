import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { artifactPlugin } from "./remote.mjs";

const require = createRequire(import.meta.url);

/**
 * Runtime plugin that lets a Node host load script remotes from disk as well as
 * HTTP. Register remotes with `type: "script"` and an mf-manifest.json entry.
 */
export function nodeRemotes() {
  return artifactPlugin({
    read: async (url, init) => url.protocol === "file:" ? new Response(await readFile(url)) : fetch(url, init),
    // The runtime derives remoteInfo.entry from the public path and treats a
    // file: path as protocol-relative, so resolve from the registered manifest.
    loadEntry({ origin, remoteInfo }) {
      const registered = origin.options.remotes.find(remote => remote.name === remoteInfo.name)?.entry;
      if (!registered || !registered.startsWith("file:")) return;
      return require(fileURLToPath(new URL(remoteInfo.entry.split("/").pop(), registered)));
    },
  });
}

const remoteName = "unkernel_remote";
let federation, registered, pending = Promise.resolve();

// One registration at a time: a remote name maps to one manifest per runtime.
function useRemote(manifestUrl, use) {
  const task = pending.then(() => {
    federation ??= createInstance({ name: "unkernel_server", plugins: [nodeRemotes()] });
    const entry = new URL(manifestUrl).href;
    if (registered !== entry) {
      federation.registerRemotes([{ name: remoteName, entry, type: "script" }], { force: Boolean(registered) });
      registered = entry;
    }
    return use(expose => federation.loadRemote(`${remoteName}/${expose}`));
  });
  pending = task.then(() => {}, () => {});
  return task;
}

export function loadNodeRemote(manifestUrl, expose) {
  return useRemote(manifestUrl, load => load(expose));
}

// Earlier callers passed connected streams and a pager attach function.
function legacyFabric(cluster) {
  const { peer, attach, ...rest } = cluster;
  return { ...rest, attach, transport: { kind: "sockets", control: peer?.control, paging: peer?.paging } };
}

export function bootNodeMachine(manifestUrl, options = {}) {
  const { cluster, ...rest } = options;
  return useRemote(manifestUrl, async load => {
    const machine = await load("machine");
    return machine.boot(cluster ? { ...rest, fabric: legacyFabric(cluster) } : rest);
  });
}

export function joinNodeMachine(manifestUrl, { control, paging, attach, maxMemoryMiB, ...fabric }) {
  return useRemote(manifestUrl, async load => {
    const machine = await load("machine");
    return machine.join({ fabric: { ...fabric, attach, maxMemoryMiB, transport: { kind: "sockets", control, paging } } });
  });
}

// The remote's own Metal addon by default. A path overrides it with a local build.
export function openMetalPageCodec(manifestUrl, nativeAddonPath) {
  return useRemote(manifestUrl, async load => {
    const memory = await load("memory");
    if (!nativeAddonPath) return memory.openMetalCodec();
    const { readTextAsset } = await import("./fabric/assets.mjs");
    const source = await readTextAsset("metal-page-codec.metal", new URL(".", manifestUrl));
    return require(resolve(nativeAddonPath)).openSource(source);
  });
}
