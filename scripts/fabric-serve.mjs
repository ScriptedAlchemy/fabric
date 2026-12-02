#!/usr/bin/env node
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../federation/node-remotes.mjs";

const argv = process.argv.slice(2);
const { values } = parseArgs({ args: argv.slice(1), options: { remote: { type: "string" } }, strict: false });
const remote = (argv[0] === "session" ? process.env.UNKERNEL_PROVIDER_REMOTE : values.remote) ?? "dist/node/mf-manifest.json";
const manifest = URL.canParse(remote) ? remote : pathToFileURL(remote).href;
const federation = createInstance({ name: "fabric_provider", plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry: manifest, type: "script" }] });
const provider = await federation.loadRemote("unkernel_remote/provider").catch(error => {
  if (argv[0] !== "session" || !process.send) throw error;
  process.send({ type: "error", error: { name: error.name, message: error.message, code: error.code } });
});
if (provider) await provider.main(argv, { remote, entry: fileURLToPath(import.meta.url) });
