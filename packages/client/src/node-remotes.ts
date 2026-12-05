// Runtime plugin that lets a Node host load script remotes from disk as well as
// HTTP. Register remotes with `type: "script"` and an mf-manifest.json entry.
//   runtime API:  createInstance({ ..., plugins: [nodeRemotes()] })
//   build time:   pluginModuleFederation({ ..., runtimePlugins: [require.resolve("@fabric/client/node-remotes")] })
// Kept free of the runtime itself so a consuming bundle can include it.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { field } from "./wire.ts";
import { artifactPlugin } from "./artifact-plugin.ts";
import type { ArtifactPluginOptions } from "./artifact-plugin.ts";

type EntryExports = NonNullable<Parameters<NonNullable<ArtifactPluginOptions["loadEntry"]>>[0]["remoteEntryExports"]>;

const require = createRequire(import.meta.url);

export function nodeRemotes() {
  return artifactPlugin({
    read: async (url, init) => url.protocol === "file:" ? new Response(new Uint8Array(await readFile(url))) : fetch(url, init),
    // The runtime derives remoteInfo.entry from the public path and treats a
    // file: path as protocol-relative, so resolve from the registered manifest.
    loadEntry({ origin, remoteInfo }) {
      const remote = origin.options.remotes.find(remote => remote.name === remoteInfo.name);
      const registered = remote && "entry" in remote ? remote.entry : undefined;
      if (!registered || !registered.startsWith("file:")) return;
      const entry: unknown = require(fileURLToPath(new URL(remoteInfo.entry.split("/").pop() ?? "", registered)));
      if (typeof field(entry, "get") !== "function" || typeof field(entry, "init") !== "function") {
        throw new TypeError("The federation entry has no get() or init() method");
      }
      // Federation's container API fixes the signatures of the two checked entry methods.
      return entry as EntryExports;
    },
  });
}

export default nodeRemotes;
