import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node-remotes.mjs";

const [manifest, directory, lang] = process.argv.slice(2);
assert.ok(["python", "node"].includes(lang));
const name = lang + "_service";
const federation = createInstance({ name: "service_publisher", plugins: [nodeRemotes()],
  remotes: [{ name, entry: pathToFileURL(resolve(manifest)).href, type: "script" }] });
const startup = await federation.loadRemote(name + "/startup");
const { encodeSnapshot } = await federation.loadRemote(name + "/machine");
const vm = await startup.launch({ cpus: 2, memoryMiB: 512 });
try {
  const response = await vm.fetch("http://127.0.0.1:8080/");
  const service = await response.json();
  assert.equal(service.runtime, lang);
  assert.equal(service.calls, 1);
  const snapshot = await vm.snapshot({ stop: true });
  await writeFile(resolve(directory, lang + ".uks"), encodeSnapshot(snapshot), { mode: 0o600 });
  await writeFile(resolve(directory, lang + ".json"), JSON.stringify(service));
} finally {
  await vm.stop();
}
