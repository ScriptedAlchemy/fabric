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
    // The runtime prefixes non-HTTP entries with https:. Remove that prefix
    // without dropping the manifest's nested entry path or URL escaping.
    loadEntry({ origin, remoteInfo }) {
      const registered = origin.options.remotes.find(remote => remote.name === remoteInfo.name)?.entry;
      if (!registered || !registered.startsWith("file:")) return;
      const entry = new URL(remoteInfo.entry.replace(/^https:(?=file:)/, ""), registered);
      if (entry.protocol === "file:") return require(fileURLToPath(entry));
    },
  });
}

export default nodeRemotes;
