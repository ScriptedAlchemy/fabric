import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { capability, createApplicationFabric, createLocalApplicationHost, Int, stream, struct, unary } from "@fabric/application";
import { createGuestServiceLoader } from "@fabric/application/guest-service";
import { createFabric } from "@fabric/cli/sdk";

const [provider, manifestUrl] = process.argv.slice(2);
if (!provider) throw new Error("Usage: node demos/services/guest-counter.mjs PROVIDER [MANIFEST_URL]");

const worker = await readFile(new URL("./guest-counter.py", import.meta.url), "utf8");
const release = createHash("sha256").update(worker).digest("hex");
const Counter = capability("example.guest-counter", 1, {
  add: unary(Int, Int),
  status: unary(struct({}), struct({ pid: Int, total: Int, updates: Int, items: Int, streams: Int })),
  count: stream(Int, Int, "Count from one to the supplied number."),
  watch: stream(struct({}), Int, "Wait for counter updates."),
});

await using fabric = createFabric({ manifestUrl });
await using session = await fabric.session({
  providers: [provider],
  image: process.env.FABRIC_PYTHON_IMAGE ?? "python:3.12-alpine",
  cpus: 1,
  memoryMiB: 512,
});
const load = createGuestServiceLoader({
  runner: session,
  command: "/usr/local/bin/python3",
  args: ["-u", "-c", worker],
  descriptor: Counter.descriptor,
  release,
});
const host = createLocalApplicationHost({ id: "python-guest", load });
await using applications = createApplicationFabric({ hosts: [host] });
const counter = await applications.create({ name: "counter", contract: Counter, release });

const first = await counter.add(4);
const second = await counter.add(8);
const status = await counter.status({});
assert.deepEqual([first, second], [4, 12]);
console.log({ first, second, guestPid: status.pid });
for await (const item of counter.count(100)) {
  console.log({ item });
  if (item === 2) break;
}
const after = await counter.status({});
assert.equal(after.pid, status.pid);
assert.equal(after.items, 2);
assert.equal(after.streams, 0);
console.log(after);
await counter.close();
