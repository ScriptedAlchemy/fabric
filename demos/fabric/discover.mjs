// Discover the contracts on registered manifests, then ask the published provider for a live layout.
import { readFile } from "node:fs/promises";
import { createInstance } from "@module-federation/enhanced/runtime";
import { fabricDiscovery } from "../../federation/discovery.mjs";
import { nodeRemotes } from "../../federation/node-remotes.mjs";

const [name, entry, trustedOrigin, tokenFile, hosts] = process.argv.slice(2);
const catalog = new Map();
const federation = createInstance({ name: "fabric_consumer_discovery",
  plugins: [nodeRemotes(), fabricDiscovery(remote => catalog.set(remote.name, remote))],
  remotes: [{ name, entry, type: "script" }] });
await federation.preloadRemote([{ nameOrAlias: name, filter: () => false, share: false, depsRemote: false }]);
const remote = catalog.get(name);
if (!remote?.exposes.includes("compute")) throw new Error(name + " does not advertise compute");
const compute = await federation.loadRemote(name + "/compute");
const provider = await compute.open(async origin => {
  if (origin !== trustedOrigin) throw new Error("No credential configured for " + origin);
  return (await readFile(tokenFile, "utf8")).trim();
});
const status = await provider.capabilities();
console.log(JSON.stringify({ remote, host: status.host, limits: status.limits, peer: status.peer, active: status.active }));
if (hosts) {
  const result = await provider.run("cat", ["/sys/devices/system/cpu/online"], { hosts: Number(hosts) });
  if (result.exitCode !== 0 || result.placement.hosts.length !== Number(hosts)) throw new Error("Unexpected placement");
  console.log(JSON.stringify({ online: result.stdout.trim(), placement: result.placement, timing: result.timing }));
}
