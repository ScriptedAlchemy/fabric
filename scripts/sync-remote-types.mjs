/**
 * Sync the Node remote's published declarations into the checkout, so an editor or an indexer resolves
 * `unkernel_remote/*` the way the Federation tests do.
 *
 * The remote generates its declarations during the federation build, but a consumer reads them over HTTP from the
 * remote's manifest rather than from a build directory, and TypeScript only reads files on disk. So this step
 * fetches them once and writes them into the checkout.
 *
 * Point it at anything that already serves the remote, an app or a provider's asset server, with `--origin URL` or
 * `FABRIC_REMOTE_ORIGIN`. With no origin it serves the local federation build on loopback for as long as the read
 * takes, so a plain `npm run build` needs nothing running.
 */
import { consumeTypes } from "@module-federation/dts-plugin/core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@fabric/provider/serve";
import { federationDirectory } from "./federation-inputs.mjs";

/** Where the declarations land. A relative path, so `test/rstest/tsconfig.json` names it whatever the build directory is. */
export const remoteTypesContext = fileURLToPath(new URL("../test/rstest/", import.meta.url));
export const remoteTypesDirectory = join(remoteTypesContext, "@mf-types/unkernel_remote");

async function manifestFrom(origin) {
  const response = await fetch(new URL("node/mf-manifest.json", origin));
  if (!response.ok) throw new Error(`The remote at ${origin} answered ${response.status} for its Node manifest`);
  return response.json();
}

/**
 * @param {string} [buildDir] the federation build to serve when no origin is given.
 * @param {{ origin?: string }} [options] an origin already serving the remote.
 */
export async function syncRemoteTypes(buildDir = federationDirectory, { origin } = {}) {
  const served = origin ? { origin, close: async () => {} } : await serve(buildDir);
  try {
    const manifest = origin ? await manifestFrom(origin)
      : JSON.parse(await readFile(join(buildDir, "node/mf-manifest.json"), "utf8"));
    const { zip, api } = manifest.metaData?.types ?? {};
    if (!zip || !api) throw new Error(`The Node remote at ${origin ?? buildDir} published no declarations. Build it first.`);
    // A manifest can name an archive the build has not written. Say that, rather than failing later on a missing
    // declaration file, because the consumer only logs its own failed download and returns.
    if (!origin) await readFile(join(buildDir, "node", zip)).catch(() => {
      throw new Error(`The Node remote's manifest names ${zip}, which ${join(buildDir, "node")} does not hold. ` +
        "Its declarations were not written by the build.");
    });
    await consumeTypes({ host: {
      context: remoteTypesContext,
      moduleFederationConfig: { name: "fabric_checkout" },
      remoteTypeUrls: { unkernel_remote: {
        alias: "unkernel_remote",
        zip: new URL(`node/${zip}`, served.origin).href,
        api: new URL(`node/${api}`, served.origin).href,
      } },
      consumeAPITypes: true,
    } });
  } finally {
    await served.close();
  }
  // consumeTypes reports a failed download on its own output and still returns, so check what it wrote.
  await readFile(join(remoteTypesDirectory, "machine.d.ts"), "utf8").catch(() => {
    throw new Error(`The remote's declarations did not reach ${remoteTypesDirectory}. ` +
      `Its archive came from ${origin ?? buildDir}; run with FEDERATION_DEBUG=true for the consumer's own reason.`);
  });
  return remoteTypesDirectory;
}

if (import.meta.main) {
  const flag = process.argv.indexOf("--origin");
  const origin = flag === -1 ? process.env.FABRIC_REMOTE_ORIGIN : process.argv[flag + 1];
  console.log(`Remote declarations in ${await syncRemoteTypes(federationDirectory, { ...(origin && { origin }) })}`);
}
