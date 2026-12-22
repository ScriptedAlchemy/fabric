import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { stageGuestImage } from "@fabric/client/guest-root-upload";
import { imageByDigest, parseJob } from "@fabric/contract";
import { runNativeJob } from "@fabric/guest/native-job";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { openGuestRoots } from "@fabric/provider/guest-roots";
import { ImageFetchError, openRegistryImage } from "@fabric/provider/image-registry";
import { nativeOptions } from "../packages/cli/src/build-dir.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { events, providerFixture, wasmBackend } from "./provider-fixture.mjs";
import { cpioFile } from "./root-tar.mjs";
import { standInRegistry } from "./stand-in-registry.mjs";

const native = await checkNative();
const member = "m".repeat(32);
const small = [[{ path: "etc", type: "dir" }, { path: "etc/base", data: "base" }], [{ path: "tool", mode: 0o755, data: "tool" }]];

/** Two providers' stores on one machine, and what they share. */
async function machine(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-image-")));
  const opened = [];
  t.after(async () => {
    await Promise.all(opened.map(roots => roots.settled()));
    await rm(directory, { recursive: true, force: true });
  });
  const shared = join(directory, "shared");
  return { directory, shared, stored: name => readdir(join(directory, name)).then(names => names.filter(name => !name.endsWith(".lock"))),
    async open(name, options = {}) {
      const roots = await openGuestRoots(join(directory, name), nativeOptions, { floor: 0, shared, ...options });
      opened.push(roots);
      return roots;
    } };
}

test("a reference by digest names a registry, a repository and an image, and nothing else does", () => {
  const digest = "a".repeat(64);
  for (const [reference, image] of [["alpine", "docker.io/library/alpine"], ["alpine:3.20", "docker.io/library/alpine"], ["team/tool", "docker.io/team/tool"],
    ["ghcr.io/team/tool:v1", "ghcr.io/team/tool"], ["registry.test:5000/tool", "registry.test:5000/tool"]]) {
    assert.deepEqual(imageByDigest(`${reference}@sha256:${digest}`), { image, sha256: digest });
  }
  for (const reference of ["alpine", "alpine:3.20", "alpine@sha256:abc", `alpine@sha512:${digest}`, `UPPER/case@sha256:${digest}`, `registry.test/../x@sha256:${digest}`, `a@b@sha256:${digest}`, `@sha256:${digest}`]) {
    assert.equal(imageByDigest(reference), undefined, reference);
  }
  const job = { isolation: "guest", where: { kind: "any" }, command: "true" };
  assert.equal(parseJob({ ...job, root: { image: "docker.io/library/alpine", sha256: digest } }).ok, true);
  for (const root of [{ image: "alpine", sha256: digest }, { image: "docker.io/a?b=c", sha256: digest }, { image: "user:secret@registry.test/a", sha256: digest },
    { image: "docker.io/library/alpine" }, { image: "docker.io/library/alpine", sha256: digest, password: "x" }]) {
    assert.equal(parseJob({ ...job, root }).ok, false, JSON.stringify(root));
  }
});

test("a registry image is read through its digests, and its token stays with the registry", async t => {
  const registry = standInRegistry(small, { config: { Env: ["PATH=/bin", "A=b=c"], User: "dev", WorkingDir: "/srv", Entrypoint: ["/tool"], Cmd: ["arg"] } });
  const kept = new Map();
  const documents = { load: async digest => kept.get(digest), save: async (digest, bytes) => { kept.set(digest, bytes); } };
  const read = (image = registry.image, fetch = registry.fetch) => openRegistryImage(image, { signal: t.signal, fetch, documents }).read(process.arch === "x64" ? "amd64" : "arm64");
  const image = await read();
  assert.deepEqual([image.env, image.user, image.cwd, image.command], [{ PATH: "/bin", A: "b=c" }, "dev", "/srv", ["/tool", "arg"]]);
  assert.deepEqual(image.layers.map(layer => `sha256:${layer.sha256}`), registry.layers.map(layer => layer.digest));
  assert.ok(registry.requests.some(request => request.host === "cdn.test"));
  assert.ok(registry.requests.filter(request => request.host !== "registry.test").every(request => request.authorization === undefined));

  assert.deepEqual(await read(registry.image, () => assert.fail("a repeat asks the registry for nothing")), image);
  for (const [digest, bytes] of kept) kept.set(digest, Buffer.concat([bytes, Buffer.from(" ")]));
  assert.deepEqual(await read(), image, "a damaged copy is read again");

  kept.clear();
  const refuses = async (options, message, image) => {
    const other = standInRegistry(small, options);
    await assert.rejects(openRegistryImage(image ?? other.image, { signal: t.signal, fetch: other.fetch }).read(process.arch === "x64" ? "amd64" : "arm64"),
      error => error instanceof ImageFetchError && message.test(error.message) && !/signature|secret/.test(error.message));
  };
  await refuses({ tamper: (path, bytes) => path.startsWith("manifests/") ? Buffer.concat([bytes, Buffer.from(" ")]) : bytes }, /does not match sha256/);
  await refuses({ tamper: (path, bytes) => path.startsWith("blobs/") ? Buffer.concat([bytes, Buffer.from(" ")]) : bytes }, /does not match sha256/);
  await refuses({ tamper: () => new Response("", { status: 403 }) }, /needs a login/);
  await refuses({ tamper: () => new Response("", { status: 429 }) }, /limits downloads/);
  await refuses({ tamper: () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }) }, /without HTTPS/);
  await refuses({}, /has no registry\.test\/team\/tool@/, { image: "registry.test/team/tool", sha256: "f".repeat(64) });
  await refuses({ architecture: "riscv64" }, /has no image for|is for linux\/riscv64/);
});

test("a wrong layer and an interrupted fetch leave nothing, and few layers download at once", async t => {
  const { open, stored, shared } = await machine(t);
  const layers = Array.from({ length: 12 }, (_, index) => [{ path: `file-${index}`, data: `layer ${index}` }]);
  let fault;
  const registry = standInRegistry(layers, { tamper: (path, bytes) => fault?.(path, bytes) ?? bytes });
  const roots = await open("one", { registryFetch: registry.fetch });
  const last = `blobs/${registry.layers.at(-1).digest}`;

  fault = (path, bytes) => path === last ? Buffer.concat([bytes.subarray(1), bytes.subarray(0, 1)]) : undefined;
  await assert.rejects(roots.stageImage(registry.image, randomUUID(), member, t.signal), /sent a layer that does not match/);
  assert.ok(registry.busiest() <= 3, `${registry.busiest()} downloads at once`);
  assert.deepEqual([await stored("one"), await stored("shared"), roots.has(registry.image.sha256), roots.pendingBytes()], [[], [], false, 0]);

  fault = (path, bytes) => path === last ? bytes.subarray(0, 10) : undefined;
  await assert.rejects(roots.stageImage(registry.image, randomUUID(), member, t.signal), ImageFetchError);

  const left = new AbortController(), reason = new Error("the submitter left");
  fault = path => { if (path === last) left.abort(reason); };
  await assert.rejects(roots.stageImage(registry.image, randomUUID(), member, left.signal), reason);
  assert.deepEqual([await stored("one"), await stored("shared"), roots.offer().cached, roots.pendingBytes()], [[], [], [], 0]);

  // The machine's lock is free again, so the next provider does not wait for the failed ones.
  {
    using lock = await tryRootBuildLock(join(shared, `${registry.image.sha256}.lock`));
    assert.ok(lock);
  }
  const full = await open("full", { registryFetch: registry.fetch, freeBytes: () => 8 });
  assert.match(await full.stageImage(registry.image, randomUUID(), member, t.signal), /needs \d+ bytes of disk space/);
  assert.deepEqual(await stored("full"), []);
});

test("providers on one machine share one file, and the last one to drop it removes it", async t => {
  const { open, stored, directory, shared } = await machine(t);
  const image = { image: "registry.test/team/tool", sha256: "d".repeat(64) }, bytes = Buffer.alloc(8192, 7);
  const registryFetch = () => assert.fail("the image is on this machine");
  await mkdir(join(directory, "one"));
  await mkdir(shared, { mode: 0o700 });
  await writeFile(join(directory, "one", image.sha256), bytes);
  await link(join(directory, "one", image.sha256), join(shared, image.sha256));

  let free = 2 ** 30;
  const options = { registryFetch, freeBytes: () => free };
  const one = await open("one", options), two = await open("two", options);
  assert.equal(two.has(image.sha256), false);
  const job = randomUUID();
  assert.deepEqual(await two.stageImage(image, job, member, t.signal), { from: "machine", bytes: 0, transferMs: 0, buildMs: 0 });
  const inode = async name => (await stat(join(directory, name, image.sha256))).ino;
  assert.equal(await inode("one"), await inode("two"));
  assert.equal(one.reclaimableBytes(one.filesystem), 0, "removing one provider's link frees nothing while the other has one");

  const lease = two.acquire(image.sha256, job, member);
  assert.deepEqual(lease.receipt, { sha256: image.sha256, cache: "hit" });
  free = 0;
  await one.reclaimDisk(1, t.signal);
  assert.deepEqual([await stored("one"), await stored("shared")], [[], [image.sha256]]);
  assert.deepEqual(await readFile(lease.image), bytes, "the other provider's guest keeps its image");
  assert.equal(two.reclaimableBytes(two.filesystem), 0);
  await lease[Symbol.asyncDispose]();
  assert.ok(two.reclaimableBytes(two.filesystem) >= bytes.length);

  {
    using _busy = await tryRootBuildLock(join(shared, `${image.sha256}.lock`));
    await two.reclaimDisk(1, t.signal);
    assert.equal(two.has(image.sha256), true, "an image another provider is taking is left alone");
  }
  await two.reclaimDisk(1, t.signal);
  assert.deepEqual([await stored("two"), await stored("shared")], [[], []]);
});

test("an image left behind by a dead provider gets an owner again", async t => {
  const { open, stored, shared } = await machine(t);
  await mkdir(shared, { mode: 0o700 });
  await writeFile(join(shared, "e".repeat(64)), Buffer.alloc(4096, 1));
  await writeFile(join(shared, ".partial"), "not an image");
  let free = 2 ** 30;
  const roots = await open("one", { freeBytes: () => free });
  assert.deepEqual(roots.offer().cached, ["e".repeat(64)]);
  free = 0;
  await roots.reclaimDisk(1, t.signal);
  assert.deepEqual([await stored("one"), await stored("shared")], [[], [".partial"]]);
});

test("a job runs an image its provider fetched, and a second provider on the machine runs it without a download", {
  skip: native.available ? false : native.reason, timeout: 120_000,
}, async t => {
  const { directory, open, stored } = await machine(t);
  const initramfs = gunzipSync(await readFile(join(native.imageDir, "initramfs.cpio.gz")));
  const busybox = cpioFile(initramfs, "bin/busybox");
  const registry = standInRegistry([
    [{ path: "bin", type: "dir" }, { path: "bin/busybox", mode: 0o755, data: busybox }, { path: "bin/sh", type: "symlink", mode: 0o777, target: "busybox" },
      { path: "bin/cat", type: "link", target: "bin/busybox" }, { path: "old", data: "old" }, { path: "owned", uid: 12, gid: 34, data: "lower" }],
    [{ path: ".wh.old" }, { path: "owned", uid: 56, gid: 78, mode: 0o600, data: "upper" }],
  ], { config: { WorkingDir: "/srv/app" }, compression: index => index ? "zstd" : "gzip" });
  const backend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) };
  const booted = [];
  const start = async (name, registryFetch) => {
    const roots = await open(name, { registryFetch });
    const home = join(directory, `home-${name}`);
    await mkdir(home);
    return providerFixture(t, { directory: home, roots, limits: { maxMemoryMiB: 2048, memoryBudgetMiB: 4096, maxSeconds: 100 }, guestBackends: [wasmBackend, backend],
      async startGuest(job) {
        booted.push(job.root.image);
        const result = await runNativeJob(job.command, job.args, { ...nativeOptions, memoryMiB: 512, root: job.root, cwd: "/srv/app", signal: t.signal });
        return { backend, exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
      } });
  };
  const run = async provider => {
    const id = randomUUID();
    const staged = await stageGuestImage(provider.address, provider.token, id, registry.image, t.signal);
    const [outcome] = (await events(await provider.submit({ root: registry.image, command: "/bin/sh",
      args: ["-c", "cat /owned; test ! -e /old && busybox stat -c ' %u:%g %a' /owned && pwd"] }, { id }))).slice(-1);
    assert.equal(outcome.stdout, "upper 56:78 600\n/srv/app\n", JSON.stringify(outcome));
    return { staged, receipt: outcome.receipt.root };
  };
  const first = await start("one", registry.fetch);
  const { staged, receipt } = await run(first);
  assert.equal(staged.fetched.from, "registry");
  assert.equal(staged.fetched.bytes, registry.layers.reduce((sum, layer) => sum + layer.size, 0));
  assert.equal(receipt.sha256, registry.image.sha256);
  assert.equal(receipt.cache, "miss");
  assert.deepEqual((await run(first)).staged, { status: "ready" }, "a repeat prepares nothing");

  const second = await start("two", () => assert.fail("the second provider downloads nothing"));
  const reused = await run(second);
  assert.equal(reused.staged.fetched.from, "machine");
  assert.equal(reused.receipt.cache, "hit");
  assert.equal((await stat(booted.at(-1))).ino, (await stat(booted[0])).ino);
  assert.deepEqual([await stored("one"), await stored("two"), await stored("shared")], Array(3).fill([registry.image.sha256]));
});
