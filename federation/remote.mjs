import { createInstance } from "@module-federation/enhanced/runtime";

const remoteName = "unkernel_remote";

/**
 * Runtime plugin for Unkernel remotes. It points each manifest's public path
 * at the directory the manifest came from, so one build works from a disk
 * directory, an HTTP origin or a service-worker mount. The remote then finds
 * its kernel, worker and native artifacts beside the manifest.
 */
export function artifactPlugin({ read = fetch, loadEntry, createScript } = {}) {
  return {
    name: "unkernel_artifacts",
    async fetch(url, init) {
      if (!new URL(url).pathname.endsWith(".json")) return;
      const response = await read(new URL(url), init);
      if (!response.ok) return response;
      const manifest = await response.json();
      if (!manifest?.metaData) return Response.json(manifest);
      manifest.metaData.publicPath = new URL(".", response.url || url).href;
      return Response.json(manifest);
    },
    // A Node remote keeps its build-time public path. Give each container the
    // directory its host registered, as a plugin on the container's own runtime.
    beforeInitContainer(args) {
      const entry = args.origin.options.remotes.find(remote => remote.name === args.remoteInfo.name)?.entry;
      if (!entry || !/^(file|https?):/.test(entry)) return args;
      const options = args.remoteEntryInitOptions;
      options.plugins = [...(options.plugins ?? []), { name: "unkernel_asset_base", assetBase: new URL(".", entry).href }];
      return args;
    },
    ...(loadEntry && { loadEntry }),
    ...(createScript && { createScript }),
  };
}

export function createRemoteLoader(name, options) {
  let registered;
  const federation = createInstance({ name, plugins: [artifactPlugin(options)] });
  return (manifestUrl) => {
    const entry = new URL(manifestUrl);
    if (registered !== entry.href) {
      federation.registerRemotes([{ name: remoteName, entry: entry.href, type: "script" }], { force: Boolean(registered) });
      registered = entry.href;
    }
    return { load: (expose) => federation.loadRemote(`${remoteName}/${expose}`) };
  };
}

export async function bootRemote(remote, options) {
  const machine = await remote.load("machine");
  return machine.boot(options);
}
