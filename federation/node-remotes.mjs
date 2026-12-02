// Runtime plugin that lets a Node host load script remotes from disk as well as
// HTTP. Register remotes with `type: "script"` and an mf-manifest.json entry.
//   runtime API:  createInstance({ ..., plugins: [nodeRemotes()] })
//   build time:   pluginModuleFederation({ ..., runtimePlugins: [require.resolve(".../federation/node-remotes.mjs")] })
// Kept free of the runtime itself so a consuming bundle can include it.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { artifactPlugin } from "./artifact-plugin.mjs";

const require = createRequire(import.meta.url);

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

export default nodeRemotes;
