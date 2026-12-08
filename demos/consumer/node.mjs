// The same consumer in Node, with the standard runtime and a disk or HTTP remote.
//   node node.mjs /path/to/node/mf-manifest.json
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/runtime";
import { nodeRemotes } from "@fabric/client/node-remotes";

const source = process.argv[2];
if (!source) throw new Error("Usage: node node.mjs /path/to/node/mf-manifest.json");
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({ name: "fabric_consumer", plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const { run } = await federation.loadRemote("unkernel_remote/machine");

const command = ["sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"]];
const report = ({ stdout, exitCode, placement, timing }) => console.log(JSON.stringify({ stdout, exitCode, placement, timing }));

// Here: a guest in this process, released when the command ends.
report(await run(...command, { cpus: 2 }));
