import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { decodeJsonText } from "@fabric/contract";
import { rootCertificates } from "node:tls";
import { certificateIdentity } from "@fabric/contract/membership-tls";
import { createFileExports } from "@fabric/provider/file-exports";
import { localExportControl } from "../src/membership.ts";
import { publishExport } from "../src/share.ts";
import { stagingDirectory, stagingScratch } from "../src/staging.ts";
import { stagingStore } from "../src/staging-store.ts";
import { storageCommand, storageOverview } from "../src/storage.ts";

// Test files that run beside this one keep images in the shared machine directory, and cleanup lists what they leave.
process.env.FABRIC_MACHINE_DIR = join(process.env.FABRIC_HOME, "staging-store-test-machine");

const day = 86_400_000;
/** Above every process ID that Linux and macOS give out. */
const deadPid = 2_147_483_647;

async function fixture(t) {
  // A control socket path on macOS holds 104 bytes.
  const home = await realpath(await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "fs-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const abandon = async (label, name = `${deadPid}-aB3xyz`, ageDays = 0) => {
    const path = join(await stagingDirectory(home, label), name);
    await mkdir(path, { mode: 0o700 });
    await writeFile(join(path, "data"), Buffer.alloc(8192));
    const at = new Date(Date.now() - ageDays * day);
    await utimes(path, at, at);
    return path;
  };
  const listed = async () => (await stagingStore(home, new Set())).map(item => item.path).sort();
  return { home, abandon, listed };
}

test("staging names its owner, and only a dead owner's directory can go", async t => {
  const { home, abandon, listed } = await fixture(t);
  const mine = await stagingScratch(home, "inputs");
  assert.match(basename(mine), new RegExp(`^${process.pid}-[A-Za-z0-9]{6}$`));
  assert.equal((await lstat(mine)).mode & 0o777, 0o700);
  const dead = await abandon("project-copy");
  assert.deepEqual(await listed(), [dead]);
  const [item] = await stagingStore(home, new Set());
  assert.ok(item.bytes >= 8192);
  assert.equal(item.reason, "owner exited");
  assert.equal(await item.remove(), true);
  await assert.rejects(lstat(dead), { code: "ENOENT" });
  assert.ok(await lstat(mine));
});

test("staging from a build that recorded no owner goes only after seven days", async t => {
  const { abandon, listed } = await fixture(t);
  await abandon("inputs", "job-abcDEF", 6);
  const old = await abandon("inputs", "job-uvwXYZ", 8);
  assert.deepEqual(await listed(), [old]);
});

test("staging that Fabric cannot prove is its own stays", async t => {
  const { home, abandon, listed } = await fixture(t);
  await abandon("inputs", "notes", 30);
  await abandon("span", `${deadPid}-aB3xyz`, 30);
  await chmod(await abandon("inputs"), 0o755);
  await writeFile(join(await stagingDirectory(home, "releases"), `${deadPid}-aB3xyz`), "a file");
  const elsewhere = join(home, "elsewhere");
  await mkdir(elsewhere);
  await symlink(elsewhere, join(await stagingDirectory(home, "image-build"), `${deadPid}-aB3xyz`));
  assert.deepEqual(await listed(), []);
});

test("staging that holds the home of a running provider stays until the provider ends", async t => {
  const { abandon, listed } = await fixture(t);
  const fleet = await abandon("loopback");
  const home = join(fleet, "fleet-1");
  await mkdir(home, { mode: 0o700 });
  const provider = createServer((_request, response) => response.end("{}")).listen(join(home, "control.sock"));
  await once(provider, "listening");
  assert.deepEqual(await listed(), []);
  provider.close();
  provider.closeAllConnections();
  await once(provider, "close");
  assert.deepEqual(await listed(), [fleet]);
});

test("staging that an export still serves stays after its owner ended", async t => {
  const { home, abandon, listed } = await fixture(t);
  const exporter = certificateIdentity(rootCertificates[0]);
  const files = await createFileExports({ exporter, home, origin: () => "https://127.0.0.1:7700", liveMembers: async () => new Set([exporter]) });
  let elsewhere = async () => [];
  const provider = createServer(async (request, response) => {
    if (!await localExportControl(request, response, files, undefined, () => elsewhere())) response.writeHead(404).end("{}");
  }).listen(join(home, "control.sock"));
  await once(provider, "listening");
  t.after(async () => { await files.close(); await provider[Symbol.asyncDispose](); });
  const path = await abandon("mount-bench");
  await mkdir(join(path, "files"));
  const [before] = await stagingStore(home, new Set());
  assert.equal(before.path, path);

  // This connection stands for a fabric share whose parent was killed.
  const { response } = await publishExport(home, { name: "bench", directory: join(path, "files"), mode: "rw", allow: "enrolled", ttlMs: 60_000 });
  assert.deepEqual(await listed(), []);
  assert.equal(await before.remove(), false, "an export published after the inventory keeps the directory");
  response.destroy();
  while (files.busy()) await new Promise(setImmediate);
  assert.deepEqual(await listed(), [path]);

  elsewhere = async () => [path];
  assert.deepEqual(await listed(), [], "a replaced build still exports it");
  elsewhere = async () => { throw new Error("no answer"); };
  assert.deepEqual(await listed(), [], "a build that does not answer may export it");
});

test("a provider that cannot list its exports keeps all staging", async t => {
  const { home, abandon, listed } = await fixture(t);
  await abandon("inputs");
  const provider = createServer((_request, response) => response.writeHead(404).end("{}")).listen(join(home, "control.sock"));
  await once(provider, "listening");
  t.after(() => provider[Symbol.asyncDispose]());
  assert.deepEqual(await listed(), []);
});

test("a directory replaced after the inventory is not removed", async t => {
  const { home, abandon } = await fixture(t);
  const path = await abandon("inputs");
  const [item] = await stagingStore(home, new Set());
  await rm(path, { recursive: true });
  await mkdir(path + ".new", { mode: 0o700 });
  await mkdir(path, { mode: 0o700 });
  assert.equal(await item.remove(), false);
  assert.ok(await lstat(path));
});

test("clean previews and removes abandoned staging, and storage counts it as reclaimable", async t => {
  const { home, abandon } = await fixture(t);
  const path = await abandon("project-copy", undefined, 3);
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  const log = t.mock.method(console, "log", () => {});
  const run = async (...args) => {
    log.mock.resetCalls();
    assert.equal(await storageCommand("clean", args), 0);
    return log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  };
  const row = (await storageOverview(home)).usage.find(row => row.name === "staging");
  assert.equal(row.owner, "staging");
  assert.ok(row.reclaimable >= 8192);
  assert.equal(row.protectedBytes, row.bytes - row.reclaimable);

  const preview = await run("--dry-run");
  assert.match(preview, /^would remove · .*iB · .*project-copy.* · owner exited · last used \d{4}-\d\d-\d\d$/m);
  assert.match(preview, /Apply with fabric clean/);
  assert.ok(await lstat(path));

  const result = decodeJsonText(await run("--json"));
  assert.ok(result.ok);
  const { stores } = result.value;
  assert.deepEqual(stores.map(({ store, path, action }) => ({ store, path, action })), [{ store: "staging", path, action: "removed" }]);
  assert.deepEqual(await readdir(join(home, "staging", "project-copy")), []);
});
