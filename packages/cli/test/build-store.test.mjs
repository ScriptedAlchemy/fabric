import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildStore } from "../src/build-store.ts";
import { bindControl } from "../src/control-socket.ts";
import { cleanStores } from "../src/host-store.ts";
import { storageOverview } from "../src/storage.ts";

const size = 64 * 1024;

async function fixture(t) {
  // A control socket path on macOS holds 104 bytes.
  const root = await realpath(await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "fb-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), builds = join(home, "builds");
  await mkdir(join(builds, "1"), { recursive: true, mode: 0o700 });
  await writeFile(join(builds, "1", "own"), Buffer.alloc(size, 1));
  return { root, home, builds };
}

test("the builds of a service that is gone are removed, and only space that is freed is counted", async t => {
  const { root, home, builds } = await fixture(t);
  const [before] = await buildStore(home, new Set());
  assert.ok(before.bytes >= size);
  const installed = join(root, "installed");
  await writeFile(installed, Buffer.alloc(16 * size, 1));
  await link(installed, join(builds, "1", "shared"));
  assert.equal((await buildStore(home, new Set()))[0].bytes, before.bytes, "the installation keeps its file");
  // Two builds that link one file free it together.
  await mkdir(join(builds, "2"));
  await link(join(builds, "1", "own"), join(builds, "2", "own"));
  assert.ok((await buildStore(home, new Set()))[0].bytes >= size);
  const row = (await storageOverview(home)).usage.find(row => row.name === "builds");
  assert.ok(row.reclaimable >= size && row.protectedBytes >= 16 * size);

  const [preview] = await cleanStores(home, true, new Set());
  assert.deepEqual([preview.path, preview.action, preview.reason], [builds, "would remove", "no service runs here"]);
  assert.equal((await cleanStores(home, false, new Set()))[0].action, "removed");
  await assert.rejects(lstat(builds), { code: "ENOENT" });
  assert.equal((await lstat(installed)).size, 16 * size);
});

test("the builds of a running provider are not listed", async t => {
  const { home } = await fixture(t);
  const provider = createServer((_request, response) => response.end("{}")).listen(join(home, "control.sock"));
  await once(provider, "listening");
  t.after(() => provider[Symbol.asyncDispose]());
  assert.deepEqual(await buildStore(home, new Set()), []);
});

test("the builds of a service that is starting, or started after the preview, stay", async t => {
  const { home, builds } = await fixture(t);
  const [item] = await buildStore(home, new Set());
  {
    // It holds the home and refuses connections until its first build listens.
    await using _service = await bindControl(home);
    assert.equal(await item.remove(), false);
  }
  const provider = createServer((_request, response) => response.end("{}"));
  await rm(join(home, "control.sock"), { force: true });
  provider.listen(join(home, "control.sock"));
  await once(provider, "listening");
  assert.equal(await item.remove(), false);
  assert.deepEqual(await readdir(builds), ["1"]);
  await provider[Symbol.asyncDispose]();
  assert.equal(await item.remove(), true);
});

test("a replaced build that outlives its service keeps the builds, with any Node and through a linked home", async t => {
  const { root, home, builds } = await fixture(t);
  const alias = join(root, "a home");
  await symlink(home, alias);
  const [item] = await buildStore(home, new Set());
  const cli = join("builds", "1", "main.mjs");
  await writeFile(join(home, cli), "console.log('ready'); setInterval(() => {}, 1000);");
  for (const named of [home, alias]) {
    // Nothing answers on the control socket and nothing holds the home.
    const build = spawn(process.execPath, [join(named, cli), "join"], { stdio: ["ignore", "pipe", "inherit"] });
    const closed = once(build, "close");
    try {
      await once(build.stdout, "data");
      assert.deepEqual(await buildStore(home, new Set()), []);
      assert.equal(await item.remove(), false, "it can also have ended its service after the preview");
      assert.deepEqual(await readdir(builds), ["1"]);
    } finally {
      build.kill("SIGKILL");
      await closed;
    }
  }
  assert.equal(await item.remove(), true);
});

test("what an interrupted setup left at the top of the home goes after seven days", async t => {
  const { home, builds } = await fixture(t);
  await rm(builds, { recursive: true });
  const leave = async (name, days, mode = 0o700) => {
    await mkdir(join(home, name), { mode });
    const at = new Date(Date.now() - days * 86_400_000);
    await utimes(join(home, name), at, at);
    return join(home, name);
  };
  const gone = [await leave(".enroll-aBc123", 8), await leave(".service-setup-aBc123", 8), await leave(".speed-native-mount-aBc123", 8)];
  const kept = [await leave(".enroll-xYz789", 6), await leave(".mine-aBc123", 30), await leave("enroll-aBc123", 30),
    await leave(".peer-setup-aBc123", 30, 0o755), await leave("environments", 30)];
  const actions = await cleanStores(home, false, new Set());
  assert.deepEqual(actions.map(item => item.path).sort(), gone.sort());
  assert.ok(actions.every(item => item.store === "setup" && item.action === "removed"));
  for (const path of kept) assert.ok(await lstat(path));
});
