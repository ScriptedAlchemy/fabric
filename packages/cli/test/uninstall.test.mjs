import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { providerIdentity, recordedHomes } from "@fabric/provider/provider-identity";
import { managedInstallAt } from "../src/managed-install.ts";
import { serviceLayout, systemdUnit } from "../src/service.ts";
import { applyUninstall, earlierImages, isHomeEntry, planUninstall, uninstallCommand } from "../src/uninstall.ts";
import { UsageError } from "../src/usage.ts";

const gone = path => assert.rejects(lstat(path), { code: "ENOENT" }, path);
const put = async (path, text = "x") => { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, text); return path; };

/** A machine of its own: nothing here reads the caller's service, processes, caches or homes. */
async function machine(t) {
  const root = await realpath(await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "fu-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = join(root, "user"), main = join(user, ".fabric"), cache = join(root, "cache", "unkernel-fabric");
  t.mock.property(process, "env", { ...process.env, HOME: user, FABRIC_HOME: main, XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"), FABRIC_MACHINE_DIR: "" });
  await providerIdentity(main);
  const layout = serviceLayout({ platform: "linux", homeDirectory: user, uid: process.getuid() });
  const calls = [], processes = [];
  const deps = { layout, install: undefined, processes: async () => processes,
    run: async (file, args) => {
      calls.push([file, ...args].join(" "));
      if (args.includes("disable")) processes.length = 0;
      return { code: 0, stdout: "", stderr: "" };
    } };
  const installService = async home => {
    const record = { schema: 1, command: "up", args: [], home, cwd: user, execPath: "/node", cli: "/cli/dist/cli/main.mjs", logPath: layout.logPath };
    await put(layout.recordPath, JSON.stringify(record));
    await put(layout.unitPath, systemdUnit(record, layout.recordPath));
    await put(layout.logPath, "log");
  };
  const log = t.mock.method(console, "log", () => {});
  const printed = () => log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  return { root, user, main, cache, layout, deps, calls, processes, installService, printed };
}

test("uninstall removes the service, every recorded home, the caches and the installation", async t => {
  const { root, user, main, cache, layout, deps, calls, processes, installService, printed } = await machine(t);
  const other = join(root, "elsewhere", "home");
  await providerIdentity(other);
  await put(join(main, "jobs.sqlite")), await put(join(main, "jobs.sqlite-wal")), await put(join(main, "environments", "environment-web", "environment.json"));
  await put(join(other, "fleet-roots", "a".repeat(64)), "image");
  // Older builds wrote this for `fabric groups`, and their homes still hold it.
  await put(join(other, "group-archives", `${"c".repeat(64)}.index`), "{}");
  await put(join(cache, "machine", "git", "repo")), await put(join(cache, "b".repeat(64), "helper"));
  await installService(main);
  const prefix = join(user, ".local");
  await put(join(prefix, "lib", "fabric-cli", "fabric")), await put(join(prefix, "lib", "fabric-cli", "app", "package.json")), await put(join(prefix, "lib", "fabric-cli", "runtime", "node"));
  await mkdir(join(prefix, "bin"));
  await link(join(prefix, "lib", "fabric-cli", "fabric"), join(prefix, "bin", "fabric"));
  await put(join(prefix, "lib", ".fabric-update", "package.tgz"));
  deps.install = await managedInstallAt(join(prefix, "bin", "fabric"));
  const mine = await put(join(prefix, "bin", "other-tool"));
  processes.push({ pid: 11, parent: 1, command: `/node /cli/dist/cli/main.mjs service run --record ${layout.recordPath}` },
    { pid: 12, parent: 11, command: "/node /home/builds/1/cli/dist/cli/main.mjs up" });

  assert.equal(await uninstallCommand(["--dry-run"], deps), 0);
  assert.match(printed(), /WORK IS LOST: it holds 1 environments and snapshots with their files: environment-web/);
  for (const path of [main, other, layout.unitPath, deps.install.installDir]) assert.ok(await lstat(path));
  assert.ok(!calls.some(call => call.includes("disable")));

  await assert.rejects(uninstallCommand([], deps), error => error instanceof UsageError && /Nothing was removed/.test(error.message));
  assert.ok(await lstat(main));

  assert.equal(await uninstallCommand(["--yes"], deps), 0);
  assert.ok(calls.includes("systemctl --user disable --now fabric.service"));
  for (const path of [main, other, cache, layout.unitPath, layout.recordPath, layout.logPath, join(root, "state", "fabric"),
    join(prefix, "lib", "fabric-cli"), join(prefix, "bin", "fabric"), join(prefix, "lib", ".fabric-update")]) await gone(path);
  assert.equal(await readFile(mine, "utf8"), "x");
  assert.deepEqual(await recordedHomes(), []);
  assert.deepEqual((await planUninstall({ ...deps, install: undefined })).targets, []);
});

test("files that Fabric did not make stay, with the home around them", async t => {
  const { root, main, cache, deps } = await machine(t);
  const volume = join(root, "volume");
  const kept = [await put(join(main, "lan.log")), await put(join(main, "fleets.json.bak")), await put(join(main, ".mine-abc123", "file")),
    await put(join(cache, "notes")), await put(join(cache, "machine", "mine", "file")), await put(join(volume, "data"))];
  await put(join(main, "roots", "image"));
  await symlink(volume, join(main, "span-scratch"));
  const stays = await applyUninstall(await planUninstall(deps), () => {});
  for (const path of kept) assert.equal(await readFile(path, "utf8"), "x");
  for (const name of ["roots", "span-scratch", "identity.pem"]) await gone(join(main, name));
  assert.ok(stays.includes(join(main, "lan.log")) && stays.includes(volume));
});

test("uninstall removes fetched images and layers from every place that keeps them", async t => {
  const { root, main, cache, deps, printed } = await machine(t);
  const digest = "c".repeat(64), pin = `${digest}.4242.${"d".repeat(16)}.${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.pin`;
  const stores = [join(cache, "machine", "images"), join(main, "fleet-roots", "images"), join(root, "cache", "fabric", "images")];
  for (const store of stores) {
    await put(join(store, digest), "image"), await put(join(store, `${digest}.lock`)), await link(join(store, digest), join(store, pin));
    await put(join(store, "layers", "e".repeat(64)), "layer");
  }
  await put(join(main, "fleet-roots", "layers", "e".repeat(64)), "layer");
  assert.equal(await uninstallCommand(["--dry-run"], deps), 0);
  assert.match(printed(), /images of earlier builds · .*\/cache\/fabric\/images$/m);
  for (const store of stores) assert.ok(await lstat(join(store, pin)));
  assert.equal(await uninstallCommand(["--yes"], deps), 0);
  for (const path of [main, cache, join(root, "cache", "fabric")]) await gone(path);

  // An empty directory goes too, and a file of someone else's stays.
  const images = stores.at(-1);
  await mkdir(images, { recursive: true, mode: 0o700 });
  await uninstallCommand(["--yes"], deps);
  await gone(dirname(images));
  await put(join(images, digest)), await put(join(images, "holiday.jpg"));
  await uninstallCommand(["--yes"], deps);
  assert.deepEqual(await readdir(images), ["holiday.jpg"]);

  // homedir() ignores this test's HOME, so without XDG_CACHE_HOME only the name is checked: an uninstall would be real.
  process.env.XDG_CACHE_HOME = "";
  assert.equal(earlierImages(), join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "fabric", "images"));
});

test("a directory without a Fabric identity is not a home", async t => {
  const { main, deps } = await machine(t);
  await writeFile(join(main, "identity.pem"), "not a key");
  await put(join(main, "roots", "image"));
  const plan = await planUninstall(deps);
  assert.deepEqual(plan.unproven.map(({ path }) => path), [main]);
  await applyUninstall(plan, () => {});
  assert.equal(await readFile(join(main, "roots", "image"), "utf8"), "x");
});

test("a cache that others can write to stays, and the list says so", async t => {
  const { cache, deps, printed } = await machine(t);
  const file = await put(join(cache, "machine", "git", "repo"));
  await chmod(join(cache, "machine"), 0o775);
  assert.equal(await uninstallCommand(["--yes"], deps), 0);
  assert.match(printed(), /^stays · .*machine · others can write to it/m);
  assert.equal(await readFile(file, "utf8"), "x");
});

test("a Fabric process outside the installed service stops everything before it starts", async t => {
  const { main, layout, deps, calls, processes, installService, printed } = await machine(t);
  await installService(main);
  processes.push({ pid: 11, parent: 1, command: `/node /cli/dist/cli/main.mjs service run --record ${layout.recordPath}` },
    { pid: 12, parent: 1, command: "/node /x/@fabric/cli/dist/cli/main.mjs join --name origin" },
    { pid: 13, parent: 1, command: "/node /x/node_modules/.bin/fabric share docs" }, { pid: 14, parent: 1, command: "vim /src/fabric/notes" });
  await assert.rejects(uninstallCommand(["--yes"], deps), /Nothing was removed/);
  assert.match(printed(), /12 · .*join --name origin/);
  assert.match(printed(), /13 · /);
  assert.doesNotMatch(printed(), /1[14] · /);
  assert.ok(!calls.some(call => call.includes("disable")));
  assert.ok(await lstat(join(main, "identity.pem")));

  // This command, and the shell that started it, do not count.
  processes.splice(1, Infinity, { pid: process.pid, parent: 21, command: "/node /x/@fabric/cli/dist/cli/main.mjs uninstall" },
    { pid: 21, parent: 1, command: "sh -c /x/bin/fabric uninstall" });
  assert.deepEqual((await planUninstall(deps)).blockers, []);
});

test("a home whose provider starts after the list stays whole, and a second run finishes", async t => {
  const { main, deps } = await machine(t);
  await put(join(main, "roots", "image"));
  const plan = await planUninstall(deps);
  const provider = createServer((_request, response) => response.end("{}")).listen(join(main, "control.sock"));
  await once(provider, "listening");
  await assert.rejects(applyUninstall(plan, () => {}), /A provider started in/);
  assert.deepEqual((await readdir(main)).filter(name => name === "roots" || name === "identity.pem"), ["identity.pem", "roots"]);
  await provider[Symbol.asyncDispose]();
  await applyUninstall(await planUninstall(deps), () => {});
  await gone(main);
});

test("uninstall knows every name that the sources write in a home", async () => {
  const names = new Set();
  for (const directory of ["../src", "../../provider/src"]) {
    const root = new URL(`${directory}/`, import.meta.url);
    for (const file of await readdir(root)) {
      if (!file.endsWith(".ts")) continue;
      const source = await readFile(new URL(file, root), "utf8");
      for (const [, name] of source.matchAll(/join\((?:resolve\()?(?:home|resolvedHome|fleetHome|options\.home|fabricHome\(\))\)?, "([^"]+)"/g)) names.add(name);
    }
  }
  assert.ok(names.size > 15, [...names].join(" "));
  // mkdtemp completes a name that ends in a hyphen.
  assert.deepEqual([...names].filter(name => !isHomeEntry(name.endsWith("-") ? `${name}aBc123` : name)), []);
});
