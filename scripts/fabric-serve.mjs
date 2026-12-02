#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../federation/node-remotes.mjs";

const argv = process.argv.slice(2);
const { values } = parseArgs({ args: argv.slice(1), options: { remote: { type: "string" } }, strict: false });
const remote = (argv[0] === "session" ? process.env.UNKERNEL_PROVIDER_REMOTE : values.remote) ?? "dist/node/mf-manifest.json";
async function loadProvider() {
  const manifest = URL.canParse(remote) ? new URL(remote) : pathToFileURL(remote);
  const response = manifest.protocol === "file:" ? new Response(await readFile(manifest)) : await fetch(manifest);
  if (!response.ok) throw new Error(`Failed to read the remote manifest: HTTP ${response.status}`);
  const { name } = await response.json();
  const federation = createInstance({ name: "fabric_provider", plugins: [nodeRemotes()],
    remotes: [{ name, entry: manifest.href, type: "script" }] });
  return federation.loadRemote(`${name}/provider`);
}

const provider = await loadProvider().catch(error => {
  if (argv[0] !== "session" || !process.send) throw error;
  process.send({ type: "error", error: { name: error.name, message: error.message, code: error.code } });
});
if (provider) await provider.main(argv, { remote, entry: fileURLToPath(import.meta.url) });
