import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { checkCommit, gitSources } from "@fabric/provider/git-sources";
import { cleanStores } from "../src/host-store.ts";
import { storageOverview } from "../src/storage.ts";
import { nearCommits, packCommit, publicAddress } from "../src/git-source.ts";

const { signal } = new AbortController();
/** Above every process ID that Linux and macOS give out. */
const deadPid = 2_147_483_647;

const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
Object.assign(environment, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com",
  GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" });
const git = (cwd, args, input = "") => execFileSync("git", args, { cwd, env: environment, input, stdio: ["pipe", "pipe", "pipe"] }).toString().trim();

/** A remote, the clone a submitter works in, and one machine that may fetch from files. */
async function fixture(t, options) {
  const home = await realpath(await mkdtemp(join(process.env.FABRIC_HOME, "git-source-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const remote = join(home, "remote"), clone = join(home, "clone"), machine = join(home, "machine");
  await mkdir(remote);
  git(remote, ["init", "-q", "-b", "main"]);
  const commit = async (files, repository = remote) => {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(join(repository, name, ".."), { recursive: true });
      await writeFile(join(repository, name), text);
    }
    git(repository, ["add", "-A"]);
    git(repository, ["commit", "-qm", "change", "--allow-empty"]);
    return git(repository, ["rev-parse", "HEAD"]);
  };
  const first = await commit({ "a.txt": "one", "deep/b.txt": "two", "large.bin": Buffer.alloc(200_000, "x") });
  git(home, ["clone", "-q", remote, clone]);
  const open = () => gitSources(machine, { protocol: "file", floorBytes: 0, ...options });
  return { home, remote, clone, machine, commit, first, address: pathToFileURL(remote).href, sources: open(), open };
}

/** What a submitter does: ask, and send what the machine lacks. */
async function prepare(sources, source, submitter = "me") {
  const near = await nearCommits(source, signal);
  const answer = await sources.checkout(source, submitter, near, signal);
  if ("directory" in answer) return { checkout: answer, sent: 0 };
  const pack = await buffer(await packCommit(source, near, answer, signal));
  await sources.receive(source, submitter, Readable.from([pack]), signal);
  const checkout = await sources.checkout(source, submitter, near, signal);
  assert.ok("directory" in checkout, checkout.reason);
  return { checkout, sent: pack.length, answer };
}

test("two jobs fetch a commit once, and each gets a complete checkout of its own", async t => {
  const { sources, address, first, remote, home, machine } = await fixture(t);
  const source = { git: address, commit: first };
  const [one, two] = await Promise.all([1, 2].map(() => sources.checkout(source, "me", [], signal)));
  assert.notEqual(one.directory, two.directory);
  const [store] = (await readdir(join(machine, "git"))).filter(name => !name.endsWith(".lock"));
  assert.equal((await readdir(join(machine, "git", store, "objects/pack"))).filter(name => name.endsWith(".pack")).length, 1);
  // The remote is not asked again, and one job's changes reach neither the store nor another job.
  await rename(remote, join(home, "gone"));
  await writeFile(join(one.directory, "a.txt"), "changed");
  for (const name of await readdir(join(one.directory, ".git/objects/pack"))) {
    await chmod(join(one.directory, ".git/objects/pack", name), 0o600);
    await writeFile(join(one.directory, ".git/objects/pack", name), "broken");
  }
  await one.close();
  await assert.rejects(access(one.directory), { code: "ENOENT" });
  const three = await sources.checkout(source, "someone else", [], signal);
  for (const { directory, notes } of [two, three]) {
    assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "one");
    assert.equal(git(directory, ["rev-parse", "HEAD"]), first);
    assert.equal(git(directory, ["status", "--porcelain"]), "");
    assert.deepEqual(notes, []);
    await assert.rejects(access(join(directory, ".git/objects/info/alternates")), { code: "ENOENT" });
  }
  await rm(join(machine, "git"), { recursive: true });
  git(two.directory, ["fsck", "--full", "--strict"]);
});

test("a test merge travels as a small pack and stays with its submitter", async t => {
  const { sources, address, clone, commit, first, remote } = await fixture(t);
  await commit({ "main.txt": "main" });
  git(remote, ["checkout", "-qb", "change", first]);
  const head = await commit({ "change.txt": "change" });
  git(clone, ["fetch", "-q", "origin"]);
  git(clone, ["checkout", "-q", "--detach", "origin/main"]);
  git(clone, ["merge", "-q", "--no-ff", "-m", "test merge", head]);
  const merge = git(clone, ["rev-parse", "HEAD"]);
  const source = { git: address, commit: merge, repository: clone };
  const { checkout, sent, answer } = await prepare(sources, source);
  assert.deepEqual(answer.have.toSorted(), git(clone, ["rev-list", "--parents", "-1", merge]).split(" ").slice(1).toSorted());
  assert.ok(sent < 1000, `sent ${sent} bytes`);
  assert.equal(git(checkout.directory, ["rev-parse", "HEAD"]), merge);
  assert.deepEqual((await readdir(checkout.directory)).toSorted(), [".git", "a.txt", "change.txt", "deep", "large.bin", "main.txt"]);
  assert.equal((await prepare(sources, source)).sent, 0);
  const other = await sources.checkout({ git: address, commit: merge }, "someone else", [], signal);
  assert.match(other.reason, /not our ref/);
  assert.ok(!other.have.includes(merge));
});

test("a private repository travels from the submitter, and nobody else can use what it sent", async t => {
  const { sources, first, clone, home, commit } = await fixture(t);
  const address = pathToFileURL(join(home, "private")).href;
  const { checkout, sent } = await prepare(sources, { git: address, commit: first, repository: clone });
  assert.ok(sent > 0);
  assert.equal(await readFile(join(checkout.directory, "deep/b.txt"), "utf8"), "two");
  // The next commit sends only its own change.
  const next = await commit({ "a.txt": "three" }, clone);
  const second = await prepare(sources, { git: address, commit: next, repository: clone });
  assert.ok(second.sent < 1000, `sent ${second.sent} bytes`);
  const thief = await sources.checkout({ git: address, commit: first }, "someone else", [], signal);
  assert.deepEqual(thief.have, []);
  // Naming a tree without having it is not enough either.
  const tree = git(clone, ["rev-parse", `${first}^{tree}`]);
  const forged = git(clone, ["commit-tree", "-m", "forged", tree]);
  const pack = execFileSync("git", ["pack-objects", "-q", "--stdout"], { cwd: clone, env: environment, input: forged + "\n" });
  await assert.rejects(sources.receive({ git: address, commit: forged }, "someone else", Readable.from([pack]), signal), /git index-pack failed|git rev-list failed/);
});

test("a pack without the commit, or with damage, is refused and leaves nothing", async t => {
  const { sources, address, clone, commit, machine } = await fixture(t);
  const mine = await commit({ "a.txt": "mine" }, clone), other = await commit({ "a.txt": "other" }, clone);
  const source = { git: address, commit: mine, repository: clone };
  const pack = await buffer(await packCommit({ ...source, commit: other }, [], { have: [], history: [] }, signal));
  const send = bytes => sources.receive(source, "me", Readable.from([bytes]), signal);
  await assert.rejects(send(pack), /git index-pack failed: .*did not receive expected object/);
  const damaged = Buffer.from(await buffer(await packCommit(source, [], { have: [], history: [] }, signal)));
  damaged[damaged.length >> 1] ^= 1;
  await assert.rejects(send(damaged), /git index-pack failed/);
  await assert.rejects(send(damaged.subarray(0, 100)), /git index-pack failed/);
  assert.deepEqual(await readdir(join(machine, "checkouts")), []);
  assert.deepEqual((await readdir(join(machine, "git"))).filter(name => !name.endsWith(".lock")), []);
});

test("an address or name that could carry a login, an option or another object is refused", async t => {
  const { sources, address, clone, first } = await fixture(t);
  for (const git of ["http://host/a", "ssh://git@host/a", "file:///etc", "ext::sh -c id", "--upload-pack=id", "https://user:secret@host/a", "https://host/a?token=secret"]) {
    assert.throws(() => checkCommit({ git, commit: first }), error => error.name === "GitSourceError" && !error.message.includes("secret"));
  }
  for (const commit of ["main", first.slice(0, 12), "--all", `${first}^`]) assert.throws(() => checkCommit({ git: "https://host/a", commit }), /full object name/);
  for (const history of [{ base: "main" }, { base: first.slice(0, 12) }, { base: "0".repeat(64) }, {}, "main", null, 1]) {
    assert.throws(() => checkCommit({ git: "https://host/a", commit: first, history }), /full object name|history is/, JSON.stringify(history));
  }
  git(clone, ["tag", "-am", "tag", "v1"]);
  const tag = git(clone, ["rev-parse", "v1"]);
  const pack = execFileSync("git", ["pack-objects", "-q", "--stdout"], { cwd: clone, env: environment, input: `${tag}\n${git(clone, ["rev-list", "--objects", "--all"])}\n` });
  await assert.rejects(sources.receive({ git: address, commit: tag }, "me", Readable.from([pack]), signal), /is a tag, not a commit/);
  assert.equal(publicAddress("git@github.com:owner/repo.git"), "https://github.com/owner/repo.git");
  assert.equal(publicAddress("ssh://git@github.com:22/owner/repo"), "https://github.com/owner/repo");
  assert.equal(publicAddress("https://user:secret@github.com/owner/repo"), "https://github.com/owner/repo");
  assert.throws(() => publicAddress("/srv/repo"), /https or ssh/);
});

test("a hostile repository runs nothing and writes nothing outside its checkout", async t => {
  const { sources, address, commit, remote, home, clone } = await fixture(t);
  const ran = join(home, "ran");
  await symlink("/etc", join(remote, "out"));
  await symlink("../../../..", join(remote, "up"));
  const head = await commit({ ".gitattributes": "* filter=evil diff=evil merge=evil ident\n", ".gitconfig": `[filter "evil"]\n\tsmudge = touch ${ran}\n`,
    "hooks/post-checkout": `#!/bin/sh\ntouch ${ran}\n`, ".gitmodules": `[submodule "x"]\n\tpath = x\n\turl = ext::sh -c touch% ${ran}\n` });
  const { directory } = await sources.checkout({ git: address, commit: head }, "me", [], signal);
  assert.equal(await readlink(join(directory, "out")), "/etc");
  assert.equal(await readlink(join(directory, "up")), "../../../..");
  await assert.rejects(access(ran), { code: "ENOENT" });
  await assert.rejects(access(join(directory, ".git/hooks/post-checkout")), { code: "ENOENT" });
  // A tree can name a path that Git itself would never add.
  const blob = git(clone, ["hash-object", "-w", "--stdin"], "x");
  for (const name of [".git", "..", ".GIT"]) {
    const inner = git(clone, ["mktree"], `100644 blob ${blob}\tconfig\n`);
    const tree = git(clone, ["mktree"], `040000 tree ${inner}\t${name}\n`);
    const bad = git(clone, ["commit-tree", "-m", "bad", tree]);
    const pack = await buffer(await packCommit({ git: address, commit: bad, repository: clone }, [], { have: [], history: [] }, signal));
    await assert.rejects(sources.receive({ git: address, commit: bad }, "me", Readable.from([pack]), signal), /git index-pack failed/, name);
  }
});

test("Git uses nothing of the machine's user", async t => {
  const { sources, address, first, home } = await fixture(t);
  await writeFile(join(home, ".gitconfig"), `[url "file:///nowhere"]\n\tinsteadOf = file://\n[core]\n\thooksPath = ${home}\n`);
  await writeFile(join(home, "post-checkout"), `#!/bin/sh\ntouch ${home}/ran\n`, { mode: 0o755 });
  const before = { HOME: process.env.HOME, GIT_DIR: process.env.GIT_DIR };
  t.after(() => { for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  Object.assign(process.env, { HOME: home, GIT_DIR: home });
  const checkout = await sources.checkout({ git: address, commit: first }, "me", [], signal);
  assert.ok("directory" in checkout, checkout.reason);
  await assert.rejects(access(join(home, "ran")), { code: "ENOENT" });
});

test("a job hears that submodules are empty and LFS files are pointers", async t => {
  const { sources, address, commit, remote, first } = await fixture(t);
  git(remote, ["update-index", "--add", "--cacheinfo", `160000,${first},vendor/lib`]);
  const head = await commit({ ".gitattributes": "*.psd filter=lfs -text\n", "art.psd": "version https://git-lfs.github.com/spec/v1\n" });
  git(remote, ["update-index", "--add", "--cacheinfo", `160000,${first},vendor/lib`]);
  git(remote, ["commit", "-qm", "module"]);
  assert.notEqual(git(remote, ["rev-parse", "HEAD"]), head);
  const { notes, directory } = await sources.checkout({ git: address, commit: git(remote, ["rev-parse", "HEAD"]) }, "me", [], signal);
  assert.deepEqual(notes, ["Submodules are not fetched, so these directories are empty: vendor/lib.", "Git LFS files are not fetched: 1 file is a pointer."]);
  assert.deepEqual(await readdir(join(directory, "vendor/lib")), []);
});

test("what a killed fetch left is ignored and removed, and a full disk or a cancelled job leaves nothing", async t => {
  const { sources, open, address, first, machine, clone } = await fixture(t);
  await sources.checkout({ git: address, commit: first }, "me", [], signal);
  const left = join(machine, "checkouts", `${deadPid}-aB3xyz`);
  await mkdir(join(left, "locked"), { recursive: true });
  await writeFile(join(left, "locked/file"), "");
  await chmod(join(left, "locked"), 0);
  await (await open().checkout({ git: address, commit: first }, "me", [], signal)).close();
  await assert.rejects(lstat(left), { code: "ENOENT" });
  const before = await readdir(join(machine, "checkouts"));
  const full = gitSources(machine, { protocol: "file", floorBytes: 2 ** 60 });
  await assert.rejects(full.checkout({ git: address, commit: first }, "me", [], signal), /leaves no room for the Git source/);
  const cancelled = new AbortController();
  const stalled = new Readable({ read() {} });
  stalled.push((await buffer(await packCommit({ git: address, commit: first, repository: clone }, [], { have: [], history: [] }, signal))).subarray(0, 50));
  const receiving = sources.receive({ git: address, commit: first }, "me", stalled, cancelled.signal);
  setTimeout(() => cancelled.abort(new Error("cancelled")), 200);
  await assert.rejects(receiving, /cancelled/);
  assert.deepEqual(await readdir(join(machine, "checkouts")), before);
});

test("many packs become one without the commits nobody used for a week, but not while a job reads them", async t => {
  const { sources, address, commit, machine, first } = await fixture(t, { maxPacks: 4 });
  const old = await sources.checkout({ git: address, commit: first }, "me", [], signal);
  const [store] = (await readdir(join(machine, "git"))).filter(name => !name.endsWith(".lock"));
  const directory = join(machine, "git", store), week = new Date(Date.now() - 8 * 86_400_000);
  const packs = async () => (await readdir(join(directory, "objects/pack"))).filter(name => name.endsWith(".pack")).length;
  let last;
  for (let index = 0; index < 4; index++) {
    last = await commit({ "a.txt": `change ${index}` });
    await sources.checkout({ git: address, commit: last }, "me", [], signal);
  }
  await utimes(join(directory, "commits", first), week, week);
  assert.equal(await packs(), 5);
  {
    using _reader = await tryRootBuildLock(directory + ".lock", "read");
    await old.close();
    assert.equal(await packs(), 5);
  }
  const current = await sources.checkout({ git: address, commit: last }, "me", [], signal);
  await current.close();
  assert.equal(await packs(), 1);
  assert.equal((await readdir(join(directory, "commits"))).length, 4);
  await rm(join(machine, "..", "remote"), { recursive: true });
  const again = await sources.checkout({ git: address, commit: last }, "me", [], signal);
  assert.equal(await readFile(join(again.directory, "a.txt"), "utf8"), "change 3");
  assert.ok("reason" in await sources.checkout({ git: address, commit: first }, "me", [], signal));
});

test("a private commit whose shared objects went is sent again", async t => {
  const { sources, address, clone, commit, machine, first } = await fixture(t);
  const mine = await commit({ "mine.txt": "mine" }, clone);
  const source = { git: address, commit: mine, repository: clone };
  assert.ok((await prepare(sources, source)).sent < 1000);
  // The shared store holds the parent, and the submitter's own store only what is new.
  for (const name of (await readdir(join(machine, "git"))).filter(name => !name.endsWith(".lock"))) {
    if ((await readdir(join(machine, "git", name, "commits"))).includes(first)) await rm(join(machine, "git", name), { recursive: true });
  }
  const { checkout } = await prepare(sources, source);
  assert.equal(await readFile(join(checkout.directory, "mine.txt"), "utf8"), "mine");
});

test("fabric clean removes a repository after a week, and a dead provider's checkouts, but nothing in use", async t => {
  const { sources, address, machine, first, home } = await fixture(t);
  await mkdir(join(home, "fabric"), { mode: 0o700 });
  const before = process.env.FABRIC_MACHINE_DIR;
  process.env.FABRIC_MACHINE_DIR = machine;
  t.after(() => { process.env.FABRIC_MACHINE_DIR = before; });
  const clean = async dryRun => (await cleanStores(join(home, "fabric"), dryRun, new Set())).map(({ store, path, action }) => [store, path, action]);
  const running = await sources.checkout({ git: address, commit: first }, "me", [], signal);
  const left = join(machine, "checkouts", `${deadPid}-aB3xyz`);
  await mkdir(left);
  await writeFile(join(machine, "git/README"), "not ours");
  assert.deepEqual(await clean(true), [["machine/checkouts", left, "would remove"]]);
  assert.deepEqual(await clean(false), [["machine/checkouts", left, "removed"]]);
  const [name] = (await readdir(join(machine, "git"))).filter(name => /^[0-9a-f]{64}$/.test(name));
  const store = join(machine, "git", name), week = new Date(Date.now() - 8 * 86_400_000);
  await utimes(join(store, "commits", first), week, week);
  await utimes(store, week, week);
  const { usage } = await storageOverview(join(home, "fabric"));
  const row = usage.find(row => row.path === machine);
  assert.ok(row.reclaimable > 0 && row.bytes > row.reclaimable, "the running job's checkout is not reclaimable");
  {
    using _reader = await tryRootBuildLock(store + ".lock", "read");
    assert.deepEqual(await clean(false), [["machine/git", store, "skipped"]]);
  }
  assert.deepEqual(await clean(false), [["machine/git", store, "removed"]]);
  assert.equal(git(running.directory, ["rev-parse", "HEAD"]), first);
  const again = await sources.checkout({ git: address, commit: first }, "me", [], signal);
  assert.equal(await readFile(join(again.directory, "a.txt"), "utf8"), "one");
});

test("a job that asks for history can list the commits and compare with the base, without the old files", async t => {
  const { sources, address, remote, commit, first } = await fixture(t);
  git(remote, ["config", "uploadpack.allowFilter", "true"]);
  git(remote, ["checkout", "-qb", "change", first]);
  const head = await commit({ "change.txt": "change" });
  git(remote, ["checkout", "-q", "main"]);
  const main = await commit({ "a.txt": "two" });
  const source = { git: address, commit: head, history: { base: main } };
  const { checkout } = await prepare(sources, { ...source, repository: undefined });
  const { directory } = checkout;
  assert.equal(git(directory, ["log", "--format=%H", `${main}..HEAD`]), head);
  assert.equal(git(directory, ["merge-base", main, "HEAD"]), first);
  assert.equal(git(directory, ["diff", "--name-only", `${main}...HEAD`]), "change.txt");
  assert.match(git(directory, ["diff", `${main}...HEAD`]), /\+change/);
  assert.equal(git(directory, ["diff", "--stat", main, "HEAD"]).includes("a.txt"), true);
  git(directory, ["fsck"]);
  await checkout.close();
  // The next one fetches nothing, and a job without history still gets one commit.
  await rename(remote, `${remote}-gone`);
  const again = await sources.checkout(source, "someone else", [], signal);
  assert.equal(git(again.directory, ["log", "--format=%H", `${main}..HEAD`]), head);
  const plain = await sources.checkout({ git: address, commit: head }, "me", [], signal);
  assert.equal(git(plain.directory, ["rev-list", "--count", "HEAD"]), "1");
  // A commit behind one that is here needs no remote either.
  assert.ok("directory" in await sources.checkout({ git: address, commit: first, history: true }, "me", [], signal));
});

test("history of a private repository travels from the submitter and serves only that submitter", async t => {
  const { sources, clone, commit, first, home } = await fixture(t);
  const address = pathToFileURL(join(home, "private")).href;
  const second = await commit({ "a.txt": "two" }, clone), third = await commit({ "new.txt": "new" }, clone);
  const source = { git: address, commit: third, repository: clone, history: { base: second } };
  const { checkout, sent } = await prepare(sources, source);
  assert.equal(git(checkout.directory, ["log", "--format=%H"]), [third, second, first].join("\n"));
  assert.equal(git(checkout.directory, ["diff", "--name-only", `${second}...HEAD`]), "new.txt");
  // The next commit sends only what is new.
  const fourth = await commit({ "new.txt": "newer" }, clone);
  const next = await prepare(sources, { ...source, commit: fourth });
  assert.ok(next.sent < 1500 && next.sent < sent, `sent ${next.sent} of ${sent} bytes`);
  assert.equal(git(next.checkout.directory, ["rev-list", "--count", "HEAD"]), "4");
  const thief = await sources.checkout({ git: address, commit: third, history: true }, "someone else", [], signal);
  assert.deepEqual([thief.have, thief.history], [[], []]);
});

test("a commit that one submitter sent with its history stays out of what others can fetch", async t => {
  const { sources, address, clone, commit, remote } = await fixture(t);
  git(remote, ["config", "uploadpack.allowFilter", "true"]);
  const mine = await commit({ "secret.txt": "mine" }, clone);
  await prepare(sources, { git: address, commit: mine, repository: clone, history: true });
  for (const history of [true, false]) {
    const thief = await sources.checkout({ git: address, commit: mine, history }, "someone else", [], signal);
    assert.match(thief.reason, /not our ref/);
    assert.ok(!thief.have.includes(mine) && !thief.history.includes(mine));
  }
});

/** A smart HTTPS server over the repositories in `root`, as a forge serves them. */
async function serve(t, root) {
  const key = join(root, "key.pem"), cert = join(root, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert,
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-days", "1"], { stdio: "ignore" });
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
    const url = new URL(request.url, "https://localhost");
    const backend = spawn("git", ["http-backend"], { env: { ...environment, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "", GIT_PROTOCOL: request.headers["git-protocol"] ?? "" } });
    request.pipe(backend.stdin);
    const chunks = [];
    backend.stdout.on("data", chunk => chunks.push(chunk));
    backend.on("close", () => {
      const output = Buffer.concat(chunks), split = output.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(output.subarray(0, split).toString().split("\r\n").map(line => line.split(": ")));
      const status = Number.parseInt(headers.Status ?? "200");
      delete headers.Status;
      response.writeHead(status, headers).end(output.subarray(split + 4));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const before = process.env.GIT_SSL_CAINFO;
  t.after(() => { if (before === undefined) delete process.env.GIT_SSL_CAINFO; else process.env.GIT_SSL_CAINFO = before; });
  process.env.GIT_SSL_CAINFO = cert;
  return { origin: `https://127.0.0.1:${server.address().port}`, cert };
}

test("a machine fetches over https, with and without history, and trusts only a certificate it knows", async t => {
  const { home, machine, remote, commit, first } = await fixture(t);
  git(remote, ["config", "uploadpack.allowFilter", "true"]);
  const second = await commit({ "a.txt": "two" });
  const { origin } = await serve(t, home);
  const address = `${origin}/remote/.git`, sources = gitSources(machine, { floorBytes: 0 });
  const plain = await sources.checkout({ git: address, commit: second }, "me", [], signal);
  assert.equal(await readFile(join(plain.directory, "a.txt"), "utf8"), "two");
  const past = await sources.checkout({ git: address, commit: second, history: true }, "me", [], signal);
  assert.equal(git(past.directory, ["log", "--format=%H"]), `${second}\n${first}`);
  delete process.env.GIT_SSL_CAINFO;
  const refused = await gitSources(join(home, "other"), { floorBytes: 0 }).checkout({ git: address, commit: second }, "me", [], signal);
  assert.match(refused.reason, /certificate/i);
});
