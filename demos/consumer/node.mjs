// The same consumer in Node, with the standard runtime and a disk or HTTP remote.
//   node demos/consumer/node.mjs [dist/node/mf-manifest.json | http://.../node/mf-manifest.json]
//   FABRIC_PROVIDER=https://host:7700 FABRIC_TOKEN=... FABRIC_HOSTS=2 node demos/consumer/node.mjs
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";

const source = process.argv[2] ?? "dist/node/mf-manifest.json";
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({ name: "fabric_consumer", plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const { run, connect } = await federation.loadRemote("unkernel_remote/machine");

const command = ["sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"]];
const report = ({ stdout, exitCode, placement, timing, provider }) => console.log(JSON.stringify({ stdout, exitCode, placement, timing, provider }));

// Here: a guest in this process, released when the command ends.
report(await run(...command, { cpus: 2 }));

// There: an execution provider that accepts work, when one is configured.
const { FABRIC_PROVIDER: url, FABRIC_TOKEN: token, FABRIC_HOSTS: hosts = "1" } = process.env;
if (url && token) {
  const provider = connect(url, { token });
  report(await provider.run(...command, { hosts: Number(hosts), cpus: 2 * Number(hosts), memoryMiB: 512,
    onEvent: event => console.error(`[provider] ${event.type}`) }));
}
