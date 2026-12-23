import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { providerIdentity, recordedHomes } from "@fabric/provider/provider-identity";
import { storageCommand, storageOverview } from "../src/storage.ts";

async function fixture(t) {
  // A control socket path on macOS holds 104 bytes.
  const root = await realpath(await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "fh-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Other test files keep images in the shared machine directory, and storage lists it when it holds anything.
  t.mock.property(process, "env", { ...process.env, XDG_STATE_HOME: join(root, "state"), FABRIC_HOME: join(root, "main"),
    FABRIC_MACHINE_DIR: join(root, "machine") });
  const use = async name => {
    const home = join(root, name);
    await providerIdentity(home);
    return home;
  };
  return { root, use, records: join(root, "state", "fabric", "homes") };
}

const paths = homes => homes.map(home => home.path).sort();

test("each home is recorded once with its last use, and a home that is gone is dropped", async t => {
  const { use, records } = await fixture(t);
  const main = await use("main"), other = await use("other");
  assert.deepEqual(paths(await recordedHomes()), [main, other]);
  const { record } = (await recordedHomes()).find(home => home.path === other);
  await utimes(record, new Date(0), new Date(0));
  const before = Date.now();
  await use("other");
  const again = await recordedHomes();
  assert.equal(again.length, 2);
  assert.ok(again.find(home => home.path === other).used >= before - 1000);
  await rm(other, { recursive: true });
  const third = await use("third");
  assert.deepEqual(paths(await recordedHomes()), [main, third]);
  assert.equal((await readdir(records)).length, 2);
});

test("a foreign or damaged record names no home", async t => {
  const { root, use, records } = await fixture(t);
  const main = await use("main");
  await writeFile(join(records, "notes.txt"), "mine");
  await writeFile(join(records, `${"a".repeat(64)}.json`), JSON.stringify({ home: root }));
  assert.deepEqual(paths(await recordedHomes()), [main]);
  await use("other");
  assert.ok((await readdir(records)).includes("notes.txt"));
});

test("a home works when its record cannot be written", async t => {
  const { root, use } = await fixture(t);
  await writeFile(join(root, "state"), "a file");
  const home = await use("main");
  assert.ok((await readdir(home)).includes("identity.pem"));
});

test("storage lists the other homes with their size, last use and state", async t => {
  const { use } = await fixture(t);
  const main = await use("main"), stopped = await use("stopped"), running = await use("running");
  await use(join("main", "staging"));
  await writeFile(join(stopped, "image"), Buffer.alloc(1024 ** 2));
  const provider = createServer((_request, response) => response.end("{}")).listen(join(running, "control.sock"));
  await once(provider, "listening");
  t.after(() => provider[Symbol.asyncDispose]());
  const { homes, usage } = await storageOverview(main);
  assert.deepEqual(homes.map(({ path, running }) => ({ path, running })), [{ path: running, running: true }, { path: stopped, running: false }]);
  assert.ok(homes[1].bytes >= 1024 ** 2);
  assert.ok(usage.every(row => row.path.startsWith(main)));
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await storageCommand("storage", []), 0);
  const text = log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(text, /1 MiB · .*\/stopped · stopped · last used \d{4}-\d\d-\d\d$/m);
});
