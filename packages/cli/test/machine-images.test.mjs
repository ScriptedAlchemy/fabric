import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openGuestRoots } from "@fabric/provider/guest-roots";
import { idleImages, openMachineImages, startOf } from "@fabric/provider/machine-images";
import { idleLayers } from "@fabric/provider/image-layer-store";
import { machineImages } from "@fabric/provider/provider-identity";
import { nativeOptions } from "../src/build-dir.ts";
import { cleanStores } from "../src/host-store.ts";
import { storageOverview } from "../src/storage.ts";

const digest = character => character.repeat(64), size = 8192, member = "m".repeat(32);
const [held, idle, fresh, layer] = [..."abcd"].map(digest);

/** A Fabric home beside the machine directory that this test's provider and `fabric clean` both use. */
async function setup(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-machine-images-"))), before = process.env.FABRIC_MACHINE_DIR;
  process.env.FABRIC_MACHINE_DIR = join(directory, "machine");
  t.after(async () => {
    process.env.FABRIC_MACHINE_DIR = before;
    await rm(directory, { recursive: true, force: true });
  });
  const home = join(directory, "home"), images = machineImages(), layers = join(images, "layers");
  await mkdir(home, { mode: 0o700 });
  await mkdir(layers, { recursive: true, mode: 0o700 });
  assert.ok(images.startsWith(join(directory, "machine")));
  return { home, images, layers };
}

const age = (path, days) => utimes(path, new Date(), new Date(Date.now() - days * 86_400_000));
async function put(directory, name, days = 8) {
  await writeFile(join(directory, name), Buffer.alloc(size, 1));
  await age(join(directory, name), days);
}
const clean = async (home, dryRun = false) => (await cleanStores(home, dryRun, new Set())).map(({ store, path, action, reason }) => [store, path.split("/").at(-1), action, reason]);

test("fabric clean never removes an image that a job holds, and removes one that nobody used for a week", async t => {
  const { home, images } = await setup(t);
  for (const name of [held, idle]) await put(images, name);
  await put(images, fresh, 6);
  await writeFile(join(images, `${held}.lock`), "");
  await writeFile(join(images, "notes.txt"), "someone else's");
  const roots = await openGuestRoots(join(home, "fleet-roots"), nativeOptions, { floor: 0, shared: images });
  t.after(() => roots.close());

  // Held from the answer to the job on, and then while it runs. Both look a week old, as in a guest that stays up.
  const job = randomUUID();
  assert.equal(roots.hold(held, job, member), true);
  await age(join(images, held), 30);
  assert.deepEqual(await clean(home, true), [["machine/images", idle, "would remove", "unused for 7 days"]]);
  assert.equal((await readdir(images)).includes(idle), true, "a preview removes nothing");
  assert.deepEqual(await clean(home), [["machine/images", idle, "removed", "unused for 7 days"]]);
  const lease = roots.acquire(held, job, member, true);
  await age(join(images, held), 30);
  assert.deepEqual(await clean(home), []);
  assert.equal((await readFile(lease.image)).length, size);

  // The end of the job is a use too, so the image stays for the next one.
  await lease[Symbol.asyncDispose]();
  assert.deepEqual(await clean(home), []);
  await age(join(images, held), 8);
  assert.deepEqual(await clean(home), [["machine/images", held, "removed", "unused for 7 days"]]);
  assert.deepEqual((await readdir(images)).sort(), [`${held}.lock`, fresh, "layers", "notes.txt"].sort());
});

test("another provider's hold protects an image until that provider dies", async t => {
  const { home, images } = await setup(t);
  await put(images, held);
  const provider = fork("-e", [`import(process.argv[1]).then(({ openMachineImages }) => {
    if (openMachineImages(process.argv[2]).pin(process.argv[3])) process.send("held");
    setInterval(() => {}, 1000);
  });`, import.meta.resolve("@fabric/provider/machine-images"), images, held], { execArgv: [] });
  t.after(() => provider.kill("SIGKILL"));
  await once(provider, "message");
  await age(join(images, held), 30);
  assert.deepEqual(await clean(home), []);

  // The name went while the job ran, so only the dead provider's pin still holds the space.
  await rm(join(images, held));
  assert.deepEqual(await clean(home), []);
  provider.kill("SIGKILL");
  await once(provider, "exit");
  const [[store, name, action, reason]] = await clean(home);
  assert.deepEqual([store, name.startsWith(`${held}.${provider.pid}.`), action, reason], ["machine/images", true, "removed", "owner exited"]);
  assert.deepEqual(await readdir(images), ["layers"]);

  // With its name still there, an image goes together with the pins of dead providers.
  await put(images, idle);
  await link(join(images, idle), join(images, `${idle}.${provider.pid}.${"0".repeat(16)}.${randomUUID()}.pin`));
  assert.deepEqual(await clean(home), [["machine/images", idle, "removed", "unused for 7 days"]]);
  assert.deepEqual(await readdir(images), ["layers"]);
});

test("an image or layer that comes into use after the listing stays", async t => {
  const { images, layers } = await setup(t);
  for (const name of [held, idle]) await put(images, name);
  for (const name of [layer, idle]) await put(layers, name);
  const find = (files, name) => files.find(file => file.path.endsWith(name));
  const listed = idleImages(images), kept = idleLayers(layers);
  using pin = openMachineImages(images).pin(held);
  await age(pin.path, 8);
  assert.equal(find(listed, held).remove(), false, "a job took it");
  await age(join(images, idle), 1);
  assert.equal(find(listed, idle).remove(), false, "a job used it and ended");
  await link(join(layers, layer), join(images, "work"));
  assert.equal(find(kept, layer).remove(), false, "a job links the layer");
  await rm(join(layers, idle));
  assert.equal(find(kept, idle).remove(), false, "another provider removed it");
  // Someone else's link counts as a use, because nobody can tell what reads it.
  await link(join(images, idle), join(images, "copy"));
  assert.deepEqual(idleImages(images), []);
  for (const name of [held, idle]) assert.equal((await lstat(join(images, name))).size, size);
});

test("an image is never idle between its build and its job, and one that goes just before the hold is fetched again", async t => {
  const { home, images } = await setup(t);
  const during = async (name, replacement, work) => {
    const mock = t.mock.method(fs, name, replacement(fs[name]));
    syncBuiltinESMExports();
    try { return await work(); }
    finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  };
  // Another provider short of space looks for idle images the moment this one gets its name.
  await writeFile(join(home, "root.img"), Buffer.alloc(size, 1));
  const other = openMachineImages(images);
  const hold = await during("renameSync", rename => (from, to) => {
    rename(from, to);
    other.reclaim(() => false);
  }, async () => openMachineImages(images).publish(held, join(home, "root.img")));
  assert.equal((await readFile(hold.path)).length, size);
  assert.equal((await readdir(images)).includes(held), true);
  hold[Symbol.dispose]();

  // The name goes after a provider has found the image and before it holds it.
  await put(images, idle);
  const asked = new Error("the registry was asked"), job = randomUUID();
  const roots = await openGuestRoots(join(home, "fleet-roots"), nativeOptions, { floor: 0, shared: images, registryFetch: async () => { throw asked; } });
  t.after(() => roots.close());
  const vanish = link => (from, to) => {
    if (from === join(images, idle)) fs.rmSync(from, { force: true });
    return link(from, to);
  };
  assert.equal(await during("linkSync", vanish, async () => roots.hold(idle, job, member)), false);
  await put(images, idle);
  await assert.rejects(during("linkSync", vanish, () => roots.stageImage({ image: "registry.test/tool", sha256: idle }, job, member, t.signal)), /the registry was asked|Could not reach/);
});

test("layers go after a week without use, and unfinished downloads with their provider", async t => {
  const { home, layers } = await setup(t);
  await put(layers, layer);
  await put(layers, fresh, 1);
  await put(layers, held);
  await link(join(layers, held), join(home, "in-use"));
  const partial = started => `.${process.pid}.${started}.${randomUUID()}.partial`, running = partial(startOf(process.pid)), dead = partial("0".repeat(16));
  for (const name of [running, dead]) await put(layers, name, 0);
  // A home on another filesystem than the machine directory keeps its own.
  await mkdir(join(home, "fleet-roots/images"), { recursive: true });
  await put(join(home, "fleet-roots/images"), idle);

  const overview = await storageOverview(home), row = name => overview.usage.find(entry => entry.name === name);
  assert.equal(row("machine").path, process.env.FABRIC_MACHINE_DIR);
  assert.equal(row("machine").reclaimable, 2 * size);
  assert.deepEqual([row("fleet-roots").reclaimable, row("fleet-roots").protectedBytes < row("fleet-roots").bytes], [size, true]);

  assert.deepEqual((await clean(home)).sort(), [["fleet-roots/images", idle, "removed", "unused for 7 days"],
    ["machine/images/layers", dead, "removed", "owner exited"], ["machine/images/layers", layer, "removed", "unused for 7 days"]].sort());
  assert.deepEqual((await readdir(layers)).sort(), [held, fresh, running].sort());
});
