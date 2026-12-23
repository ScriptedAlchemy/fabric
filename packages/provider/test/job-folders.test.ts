import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { nodeFs } from "@fabric/guest/filesystem";
import { jobFolders } from "../src/job-folders.ts";

const read = { read: true, write: false, truncate: false, append: false };

async function folder(t: TestContext, name: string) {
  const parent = await mkdtemp(join(process.env.FABRIC_HOME!, "job-folders-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, name);
  await mkdir(join(directory, "deep"), { recursive: true });
  await writeFile(join(directory, "file"), name);
  await writeFile(join(directory, "deep/file"), name);
  return { directory, fs: nodeFs(directory) };
}

const text = async (fs: ReturnType<typeof jobFolders>["fs"], path: string) => {
  const file = await fs.open(path, read);
  try { return Buffer.from(await file.read(0, 100)).toString(); }
  finally { await file.close?.(); }
};

test("a running guest sees a job's folders appear and go, and nothing lists the jobs", async t => {
  const { fs, show, hide } = jobFolders();
  const [source, inputs] = [await folder(t, "source"), await folder(t, "inputs")];
  await assert.rejects(async () => fs.getattr("/one"), { code: "ENOENT" });
  show("one", [source.fs, inputs.fs]);
  assert.equal(await text(fs, "/one/0/deep/file"), "source");
  assert.equal(await text(fs, "/one/1/file"), "inputs");
  assert.deepEqual(await fs.readdir("/"), []);
  assert.deepEqual(await fs.readdir("/one"), []);
  await assert.rejects(async () => fs.getattr("/one/2"), { code: "ENOENT" });
  assert.throws(() => show("one", []), /repeated/);
  hide("one");
  for (const path of ["/one", "/one/0", "/one/0/file"]) await assert.rejects(async () => fs.getattr(path), { code: "ENOENT" });
  show("one", [inputs.fs]);
  assert.equal(await text(fs, "/one/0/file"), "inputs");
});

test("a walk answers as asking for each name would, from any directory", async t => {
  const { fs, show } = jobFolders();
  show("one", [(await folder(t, "source")).fs]);
  const types = async (path: string, names: string[]) => (await fs.walk!(path, names)).map(attr => attr.type);
  assert.deepEqual(await types("/", ["one", "0", "deep", "file"]), ["dir", "dir", "dir", "file"]);
  assert.deepEqual(await types("/", ["one", "0", "file", "more"]), ["dir", "dir", "file"]);
  assert.deepEqual(await types("/one/0", ["deep", "missing"]), ["dir"]);
  await assert.rejects(async () => fs.walk!("/", ["two", "0"]), { code: "ENOENT" });
  const { file, attr } = await fs.openAttr!("/one/0/file", read);
  assert.equal(attr.type, "file");
  await file.close?.();
});

test("changes stay inside one folder of one job", async t => {
  const { fs, show } = jobFolders();
  const [mine, readable, other] = [await folder(t, "mine"), await folder(t, "readable"), await folder(t, "other")];
  await symlink("../../other/0/file", join(mine.directory, "link"));
  show("mine", [mine.fs, readable.fs]);
  show("other", [other.fs]);
  await fs.rename!("/mine/0/file", "/mine/0/moved");
  assert.equal(await readFile(join(mine.directory, "moved"), "utf8"), "mine");
  for (const to of ["/mine/1/stolen", "/other/0/stolen"]) {
    await assert.rejects(async () => fs.rename!("/mine/0/moved", to), { code: "EXDEV" });
    await assert.rejects(async () => fs.link!("/mine/0/moved", to), { code: "EXDEV" });
  }
  for (const top of ["/", "/mine", "/mine/0"]) {
    await assert.rejects(async () => fs.remove!(top, true), { code: "EPERM" });
    await assert.rejects(async () => fs.setattr!(top, { mode: 0o777 }), { code: "EPERM" });
  }
  await assert.rejects(async () => fs.mkdir!("/new", 0o755), { code: "ENOENT" });
  await assert.rejects(async () => fs.open("/mine/0/link", read), "the link is the guest's to resolve");
  assert.equal(await fs.readlink!("/mine/0/link"), "../../other/0/file");
  await assert.rejects(async () => fs.open("/mine/0/../../other/0/file", read));
});
