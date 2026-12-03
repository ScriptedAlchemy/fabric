import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node-remotes.mjs";

const [manifest, ...args] = process.argv.slice(2);
if (!manifest) throw new Error("Usage: node demos/omarchy/shell.mjs MANIFEST [bash arguments]");
const entry = URL.canParse(manifest) ? manifest : pathToFileURL(resolve(manifest)).href;
const host = createInstance({ name: "omarchy_node_shell", plugins: [nodeRemotes()],
  remotes: [{ name: "omarchy_installer", entry, type: "script" }] });
const { launch, shell } = await host.loadRemote("omarchy_installer/startup");
const vm = await launch({ iso: process.env.OMARCHY_ISO });
try {
  const result = await shell(vm, args.length ? args : ["-c", 'cat /etc/os-release; uname -m; echo "Bash $BASH_VERSION"']);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode ?? 1;
} finally {
  await vm.stop();
}
