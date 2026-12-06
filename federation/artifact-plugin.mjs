// No runtime import here, so a consuming bundle can include this as a runtime plugin.
/**
 * Runtime plugin for Unkernel remotes. It points each manifest's public path
 * at the directory the manifest came from, so one build works from a disk
 * directory, an HTTP origin or a service-worker mount. The remote then finds
 * its kernel, worker and native artifacts beside the manifest.
 */
export function artifactPlugin({ read = fetch, loadEntry, createScript } = {}) {
  const assetBases = new WeakMap();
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
    beforeInitRemote({ remoteInfo, remoteSnapshot }) {
      const base = remoteSnapshot?.publicPath;
      // A cached snapshot also carries the final manifest URL after redirects.
      if (typeof base === "string" && /^(file|https?):/.test(base)) assetBases.set(remoteInfo, new URL(".", base).href);
    },
    // A Node remote keeps its build-time public path. Pass its resolved asset
    // directory as a plugin on the container's own runtime.
    beforeInitContainer(args) {
      const entry = args.origin.options.remotes.find(remote => remote.name === args.remoteInfo.name)?.entry;
      const assetBase = assetBases.get(args.remoteInfo) ?? (entry && /^(file|https?):/.test(entry) ? new URL(".", entry).href : undefined);
      if (!assetBase) return args;
      const options = args.remoteEntryInitOptions;
      options.plugins = [...(options.plugins ?? []), { name: "unkernel_asset_base", assetBase }];
      return args;
    },
    ...(loadEntry && { loadEntry }),
    ...(createScript && { createScript }),
  };
}
