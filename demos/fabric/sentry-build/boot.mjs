import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../../federation/node.mjs";

const [manifest, kernel, root] = process.argv.slice(2);
assert.ok(manifest && kernel && root, "Pass the Node federation manifest, ARM64 kernel Image, and Sentry root.ext4");
const entry = URL.canParse(manifest) ? manifest : pathToFileURL(resolve(manifest)).href;
const machine = await loadNodeRemote(entry, "machine");
let tail = "";
let exitStatus;
const guest = await machine.runLinuxImage({
  kernel: resolve(kernel),
  root: resolve(root),
  cpus: 20,
  memoryMiB: 15360,
  append: "console=hvc0 root=/dev/vda rootfstype=ext4 ro init=/init panic=2 loglevel=5",
  signal: AbortSignal.timeout(30 * 60 * 1000),
  onConsole(bytes) {
    process.stdout.write(bytes);
    const lines = (tail + bytes.toString()).split("\n");
    tail = lines.pop();
    for (const line of lines) {
      const match = /^FABRIC_SENTRY_VM_EXIT=(\d+)\r?$/.exec(line);
      if (match) exitStatus = Number(match[1]);
    }
  },
});
await guest.exited;
assert.equal(exitStatus, 0, "Sentry guest did not finish successfully");
