import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { machineStore } from "../src/machine-store.ts";

const exclusive = { read: true, write: true, truncate: false, append: false };
const lock = { type: 1, block: false, start: 0, length: 0, procId: 1 };
const taken = { status: 0 }, busy = { status: 1 };

async function storeDirectory(t: TestContext) {
  // The private test home is on a disk, which a store needs on Linux.
  const parent = await mkdtemp(join(process.env.FABRIC_HOME!, "machine-store-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return join(parent, "machine");
}

test("guests of one provider contend for a lock in the machine store, and a guest that ends lets go of it", async t => {
  const directory = await storeDirectory(t), store = machineStore(directory);
  t.after(() => store.close());
  const [first, second] = [await store.mount(), await store.mount()];
  const created = await first.execute({ op: "create", args: ["/key", 0o600] }) as { handle: string };
  const other = await second.execute({ op: "open", args: ["/key", exclusive] }) as { handle: string };
  const take = (mount: typeof first, handle: string) => mount.execute({ op: "lockFile", args: [handle, lock] });
  assert.deepEqual(await take(first, created.handle), taken);
  assert.deepEqual(await take(second, other.handle), busy);
  await first.close();
  assert.deepEqual(await take(second, other.handle), taken);
});

test("a lock taken again every few minutes outlasts the limit for idle files", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const store = machineStore(await storeDirectory(t));
  t.after(() => store.close());
  const [setup, waiting] = [await store.mount(), await store.mount()];
  const { handle } = await setup.execute({ op: "create", args: ["/key", 0o600] }) as { handle: string };
  const again = () => setup.execute({ op: "lockFile", args: [handle, lock] });
  await again();
  for (let minutes = 0; minutes < 60; minutes += 5) {
    t.mock.timers.tick(5 * 60_000);
    assert.deepEqual(await again(), taken);
  }
  const attempt = async () => {
    const other = await waiting.execute({ op: "open", args: ["/key", exclusive] }) as { handle: string };
    return waiting.execute({ op: "lockFile", args: [other.handle, lock] });
  };
  assert.deepEqual(await attempt(), busy);
  t.mock.timers.tick(31 * 60_000);
  await assert.rejects(Promise.resolve(again()), { code: "EBADF" });
  assert.deepEqual(await attempt(), taken);
});

test("the machine store outlives the provider that made it", async t => {
  const directory = await storeDirectory(t), before = machineStore(directory);
  const mount = await before.mount();
  const { handle } = await mount.execute({ op: "create", args: ["/kept", 0o600] }) as { handle: string };
  await mount.execute({ op: "write", args: [handle, 0, Buffer.from("layer")] });
  await before.close();
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const after = machineStore(directory);
  t.after(() => after.close());
  await (await after.mount()).execute({ op: "getattr", args: ["/kept"] });
  assert.equal(await readFile(join(directory, "kept"), "utf8"), "layer");
});

test("a store that others can read is refused, and used again once it is private", async t => {
  const directory = await storeDirectory(t), store = machineStore(directory);
  t.after(() => store.close());
  await store.mount();
  await store.close();
  await chmod(directory, 0o755);
  const again = machineStore(directory);
  t.after(() => again.close());
  await assert.rejects(again.mount(), /owner-only/);
  await chmod(directory, 0o700);
  await again.mount();
});
