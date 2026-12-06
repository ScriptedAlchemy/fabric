import type { ModuleFederationRuntimePlugin as RuntimePlugin } from "@module-federation/runtime";
import { isRecord } from "@fabric/contract/wire";

export interface ArtifactPluginOptions {
  read?: (url: URL, init?: RequestInit) => Promise<Response>;
  loadEntry?: RuntimePlugin["loadEntry"];
  createScript?: RuntimePlugin["createScript"];
}

// No runtime import here, so a consuming bundle can include this as a runtime plugin.
/**
 * Runtime plugin for Unkernel remotes. It points each manifest's public path
 * at the directory the manifest came from, so one build works from a disk
 * directory, an HTTP origin or a service-worker mount. The remote then finds
 * its kernel, worker and native artifacts beside the manifest.
 */
export function artifactPlugin({ read = fetch, loadEntry, createScript }: ArtifactPluginOptions = {}): RuntimePlugin {
  return {
    name: "unkernel_artifacts",
    fetch(url, init) {
      if (!new URL(url).pathname.endsWith(".json")) return;
      return read(new URL(url), init).then(async response => {
        if (!response.ok) return response;
        const manifest: unknown = await response.json();
        if (!isRecord(manifest) || !isRecord(manifest.metaData)) return Response.json(manifest);
        manifest.metaData.publicPath = new URL(".", response.url || url).href;
        return Response.json(manifest);
      });
    },
    // A Node remote keeps its build-time public path. Give each container the
    // directory its host registered, as a plugin on the container's own runtime.
    beforeInitContainer(args) {
      const remote = args.origin.options.remotes.find(remote => remote.name === args.remoteInfo.name);
      const entry = remote && "entry" in remote ? remote.entry : undefined;
      if (!entry || !/^(file|https?):/.test(entry)) return args;
      // The bundled container accepts plugins in its init options; the SDK declaration omits them.
      const options = args.remoteEntryInitOptions as typeof args.remoteEntryInitOptions & { plugins?: RuntimePlugin[] };
      const assetPlugin = { name: "unkernel_asset_base", assetBase: new URL(".", entry).href };
      options.plugins = [...(options.plugins ?? []), assetPlugin];
      return args;
    },
    ...(loadEntry && { loadEntry }),
    ...(createScript && { createScript }),
  };
}
