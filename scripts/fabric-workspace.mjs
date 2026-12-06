import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { once } from "node:events";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";

const [mode, configPath] = process.argv.slice(2);
if (!configPath || !["serve", "serve-files"].includes(mode)) {
  throw new Error("Usage: node scripts/fabric-workspace.mjs <serve|serve-files> config.json");
}
const config = JSON.parse(readFileSync(configPath, "utf8"));
const read = (path) => readFileSync(resolve(dirname(configPath), path));
const token = (path) => read(path).toString().trim();

const { bind = "127.0.0.1", port = 0, tls, tokenFile, ...options } = config;
if (!tls && !["127.0.0.1", "::1"].includes(bind)) throw new Error("Listening beyond loopback requires TLS");
const credentials = {
  ...options, token: token(tokenFile),
  tls: tls && { key: read(tls.key), cert: read(tls.cert) },
};
let server, ready;
if (mode === "serve-files") {
  if (typeof options.root !== "string" || !options.root) throw new TypeError("Configure a filesystem root");
  const root = resolve(dirname(configPath), options.root);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const { createFilesystemServer } = await import("@fabric/provider/filesystem-provider");
  server = await createFilesystemServer({ ...credentials, root });
  ready = { type: "filesystem-ready", root };
} else {
  server = await createWorkspaceServer(credentials);
  ready = { type: "workspace-ready", host: options.name };
}
server.listen(port, bind);
await once(server, "listening");
console.log(JSON.stringify({ ...ready, ...server.address() }));
const stop = () => {
  server.cancelJobs?.();
  server.close();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
