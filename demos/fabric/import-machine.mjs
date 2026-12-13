// Import a federated Unkernel machine with the standard Module Federation
// runtime, print local capabilities, then boot a local guest.
//   node demos/fabric/import-machine.mjs dist/node/mf-manifest.json
//   node demos/fabric/import-machine.mjs http://127.0.0.1:4173/node/mf-manifest.json
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { manifestUrl } from "@fabric/cli";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "@fabric/client/node";

const source = process.argv[2];
const entry = source === undefined ? manifestUrl().href : URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({
  name: "fabric_host",
  remotes: [{ name: "unkernel_remote", entry, type: "script" }],
  plugins: [nodeRemotes()],
});

const machine = await federation.loadRemote("unkernel_remote/machine");
const capabilities = await machine.capabilities();
console.log(JSON.stringify(capabilities));
const vm = await machine.boot();
try {
  const { stdout } = await vm.exec("uname", ["-sm"]);
  console.log(`Booted ${stdout.trim()} from ${entry}`);
} finally {
  await vm.stop();
}
