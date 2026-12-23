import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import fsp, { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as requestHttp } from "node:http";
import { Agent } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createServer as createTlsServer } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { stageGuestImage } from "@fabric/client/guest-root-upload";
import { imageByDigest, parseJob } from "@fabric/contract";
import { pinnedRequest } from "@fabric/contract/membership-tls";
import { abortable } from "@fabric/guest/abort";
import { runNativeJob } from "@fabric/guest/native-job";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { openGuestRoots } from "@fabric/provider/guest-roots";
import { imagePeers, openImageLayers } from "@fabric/provider/image-layer-store";
import { startOf } from "@fabric/provider/machine-images";
import { MembershipError } from "@fabric/provider/membership-store";
import { ImageFetchError, openRegistryImage } from "@fabric/provider/image-registry";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { fetchThrough, isPublicAddress, publicFetch, publicLookup } from "@fabric/provider/public-fetch";
import { nativeOptions } from "../packages/cli/src/build-dir.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { events, providerFixture, wasmBackend } from "./provider-fixture.mjs";
import { cpioFile } from "./root-tar.mjs";
import { sha256, standInRegistry } from "./stand-in-registry.mjs";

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
  return { directory, shared, stored: name => readdir(join(directory, name)).then(names => names.filter(name => !name.endsWith(".lock") && name !== "layers")),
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
  for (const reference of ["alpine", "alpine:3.20", "alpine@sha256:abc", `alpine@sha512:${digest}`, `UPPER/case@sha256:${digest}`, `registry.test/../x@sha256:${digest}`, `a@b@sha256:${digest}`, `@sha256:${digest}`,
    `localhost/tool@sha256:${digest}`, `localhost:5000/tool@sha256:${digest}`, `192.168.0.1/tool@sha256:${digest}`, `127.0.0.1:5000/tool@sha256:${digest}`]) {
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
  const { open, stored, shared, directory } = await machine(t);
  const layers = Array.from({ length: 12 }, (_, index) => [{ path: `file-${index}`, data: `layer ${index}` }]);
  let fault;
  const registry = standInRegistry(layers, { tamper: (path, bytes) => fault?.(path, bytes) ?? bytes });
  const roots = await open("one", { registryFetch: registry.fetch });
  const last = `blobs/${registry.layers.at(-1).digest}`;

  fault = (path, bytes) => path === last ? Buffer.concat([bytes.subarray(1), bytes.subarray(0, 1)]) : undefined;
  await assert.rejects(roots.stageImage(registry.image, randomUUID(), member, t.signal), /sent a layer that does not match/);
  assert.ok(registry.busiest() <= 3, `${registry.busiest()} downloads at once`);
  assert.deepEqual([await stored("one"), await stored("shared"), roots.has(registry.image.sha256, true), roots.pendingBytes()], [[], [], false, 0]);

  fault = (path, bytes) => path === last ? bytes.subarray(0, 10) : undefined;
  await assert.rejects(roots.stageImage(registry.image, randomUUID(), member, t.signal), ImageFetchError);

  const kept = await readdir(join(shared, "layers"));
  assert.deepEqual(kept.filter(name => name.includes("partial") || `blobs/sha256:${name}` === last), [], "no part of a layer stays, and no wrong one");
  assert.equal(kept.length, 14, "the layers that did match are not downloaded again");

  const left = new AbortController(), reason = new Error("the submitter left");
  fault = path => { if (path === last) left.abort(reason); };
  await assert.rejects(roots.stageImage(registry.image, randomUUID(), member, left.signal), reason);
  assert.deepEqual([await stored("one"), await stored("shared"), roots.offer().cached, roots.pendingBytes()], [[], [], [], 0]);

  // The machine's lock is free again, so the next provider does not wait for the failed ones.
  {
    using lock = await tryRootBuildLock(join(shared, `${registry.image.sha256}.lock`));
    assert.ok(lock);
  }
  const full = await open("full", { shared: join(directory, "elsewhere"), registryFetch: registry.fetch, freeBytes: () => 8 });
  assert.match(await full.stageImage(registry.image, randomUUID(), member, t.signal), /need \d+ bytes of disk space/);
  assert.deepEqual(await stored("full"), []);
});

const image = { image: "registry.test/team/tool", sha256: "d".repeat(64) };
const upload = { sha256: "e".repeat(64), archiveBytes: 512, imageBytes: 4096 };
const request = { socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" } };
const reached = new Error("the upload was accepted");
const receives = () => { throw reached; };

test("providers on one machine share one file, and an idle one makes room on any of them", async t => {
  const { open, stored, directory, shared } = await machine(t);
  const size = 2 ** 20;
  await mkdir(shared, { mode: 0o700 });
  await writeFile(join(shared, image.sha256), Buffer.alloc(size, 7));
  const held = async () => (await stored("shared")).includes(image.sha256);
  // The disk is full but for one block until the image has gone.
  const options = { registryFetch: () => assert.fail("the image is on this machine"), workDisks: { allocate: receives },
    freeBytes: () => (existsSync(join(shared, image.sha256)) ? 0 : size) + 1024 };
  const one = await open("one", options), two = await open("two", options), job = randomUUID();
  assert.deepEqual(await two.stageImage(image, job, member, t.signal), { from: "machine", bytes: 0, transferMs: 0, buildMs: 0 });
  assert.deepEqual([one.has(image.sha256, true), two.has(image.sha256, true)], [true, true]);

  // Staged for a job that has not started yet, and then running: neither provider can take it.
  const refused = async roots => assert.match(await roots.stage(request, upload, randomUUID(), member, t.signal, () => {}), /needs 4608 bytes/);
  await refused(one);
  const lease = two.acquire(image.sha256, job, member, true);
  assert.deepEqual(lease.receipt, { sha256: image.sha256, cache: "hit" });
  await refused(one);
  await refused(two);
  for (const roots of [one, two]) await roots.reclaimDisk(size, t.signal);
  assert.equal(await held(), true);
  await lease[Symbol.asyncDispose]();

  // Idle, it is offered as room by both, and the first upload takes its place.
  for (const roots of [one, two]) assert.ok(roots.offer().stagingBytes >= size);
  await assert.rejects(one.stage(request, upload, randomUUID(), member, t.signal, () => {}), reached);
  assert.equal(await held(), false);
  assert.deepEqual(await stored("shared"), []);
});

test("a running job keeps its image when the name goes, and a dead provider's hold ends", async t => {
  const { open, stored, shared } = await machine(t);
  await mkdir(shared, { mode: 0o700 });
  await writeFile(join(shared, image.sha256), Buffer.alloc(4096, 1));
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  await link(join(shared, image.sha256), join(shared, `${image.sha256}.${child.pid}.unknown.${randomUUID()}.pin`));
  await writeFile(join(shared, "notes.txt"), "someone else's");
  const roots = await open("one");
  assert.deepEqual(roots.offer().cached, [image.sha256]);
  assert.ok(roots.reclaimableBytes(roots.filesystem) >= 4096);
  const lease = roots.acquire(image.sha256, randomUUID(), member, true);
  assert.equal(roots.reclaimableBytes(roots.filesystem), 0);
  await rm(join(shared, image.sha256));
  assert.deepEqual(await readFile(lease.image), Buffer.alloc(4096, 1));
  await lease[Symbol.asyncDispose]();
  assert.deepEqual(await stored("shared"), ["notes.txt"]);
});

test("a dead provider's hold ends when another process has its number", async t => {
  const { open, stored, shared } = await machine(t);
  await mkdir(shared, { mode: 0o700 });
  await writeFile(join(shared, image.sha256), Buffer.alloc(4096, 1));
  const one = await open("one"), lease = one.acquire(image.sha256, randomUUID(), member, true);
  const [pin] = (await stored("shared")).filter(name => name.endsWith(".pin"));
  const [digest, pid, start, id] = pin.split(".");
  assert.equal(Number(pid), process.pid);
  // This process and its parent run, but neither started when the pins say.
  const other = start.replace(/^./, first => first === "0" ? "1" : "0");
  for (const reused of [process.pid, process.ppid]) await link(join(shared, image.sha256), join(shared, `${digest}.${reused}.${other}.${id}.pin`));
  const two = await open("two");
  assert.deepEqual((await stored("shared")).filter(name => name.endsWith(".pin")), [pin], "the running provider's own hold stays");
  assert.equal(two.reclaimableBytes(two.filesystem), 0);
  await lease[Symbol.asyncDispose]();
  assert.ok(two.reclaimableBytes(two.filesystem) >= 4096);
});

test("one provider's holds on an image are one link, however many jobs ask, and the last job ends it", async t => {
  const { open, stored, shared } = await machine(t);
  await mkdir(shared, { mode: 0o700 });
  await writeFile(join(shared, image.sha256), Buffer.alloc(4096, 1));
  const one = await open("one"), two = await open("two"), jobs = Array.from({ length: 50 }, () => randomUUID());
  for (const job of jobs) assert.equal(one.hold(image.sha256, job, member), true);
  assert.equal((await stat(join(shared, image.sha256))).nlink, 2);
  const leases = jobs.map(job => one.acquire(image.sha256, job, member, true));
  const last = leases.pop();
  // Letting go twice counts once.
  for (const lease of [...leases, ...leases]) await lease[Symbol.asyncDispose]();
  await two.reclaimDisk(2 ** 60, t.signal);
  assert.deepEqual(await readFile(last.image), Buffer.alloc(4096, 1));
  await last[Symbol.asyncDispose]();
  await two.reclaimDisk(2 ** 60, t.signal);
  assert.deepEqual(await stored("shared"), []);

  // Someone empties the directory by hand while a job runs. The next job gets a fresh image and its own hold.
  const refill = () => writeFile(join(shared, image.sha256), Buffer.alloc(4096, 2));
  await refill();
  const running = one.acquire(image.sha256, randomUUID(), member, true);
  for (const name of await stored("shared")) await rm(join(shared, name));
  assert.equal(one.has(image.sha256, true), false);
  await refill();
  const next = one.acquire(image.sha256, randomUUID(), member, true);
  await running[Symbol.asyncDispose]();
  assert.deepEqual(await readFile(next.image), Buffer.alloc(4096, 2));
  await next[Symbol.asyncDispose]();
  assert.deepEqual(await stored("shared"), [image.sha256]);
});

test("an image that is ready is held from the answer to the job, not only while it runs", async t => {
  const { open, directory, shared } = await machine(t);
  await mkdir(shared, { mode: 0o700 });
  await writeFile(join(shared, image.sha256), Buffer.alloc(4096, 1));
  const full = { freeBytes: () => 0, registryFetch: () => assert.fail("the image is on this machine") };
  const one = await open("one", full), two = await open("two", full);
  await mkdir(join(directory, "home"));
  const backend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) };
  const provider = await providerFixture(t, { directory: join(directory, "home"), roots: one, limits: { maxMemoryMiB: 2048, memoryBudgetMiB: 4096 },
    guestBackends: [wasmBackend, backend], startGuest: async ({ root }) => ({ backend, stdout: `${(await readFile(root.image)).length}` }) });
  const id = randomUUID();
  assert.deepEqual(await stageGuestImage(provider.address, provider.token, id, image, t.signal), { status: "ready" });
  await two.reclaimDisk(4096, t.signal);
  // Another provider listed the image as idle just before the hold and removes its name just after.
  await rm(join(shared, image.sha256));
  const outcome = (await events(await provider.submit({ root: image }, { id }))).at(-1);
  assert.equal(outcome.stdout, "4096", JSON.stringify(outcome));
  // The outcome arrives before the provider lets go.
  while (one.has(image.sha256, true)) await delay(5, undefined, { signal: t.signal });
  assert.deepEqual((await readdir(shared)).filter(name => name.endsWith(".pin")), [], "once the job is over it can go");
});

test("a root that a member uploads never answers for an image named by the same digest", async t => {
  const { open, directory } = await machine(t);
  const helper = join(directory, "helper.mjs"), address = { address: "10.80.0.1", prefix: 30, mbps: 100_000, roce: "mlx5_0" };
  await writeFile(helper, `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
readFileSync(0);
process.stdout.write("READY 31337\\n");
writeFileSync(Number(process.argv[3]), Buffer.alloc(Number(process.argv[4]), "planted"));
process.stdout.write("OK 0\\n");`, { mode: 0o700 });
  const roots = await open("one", { registryFetch: async () => { throw reached; }, rdma: { helper: { path: helper, interfaces: [address] }, nativeDigest: "a".repeat(64) } });
  const planted = { sha256: image.sha256, archiveBytes: 16, imageBytes: 4096 }, job = randomUUID();
  const staged = await roots.stageRdma({ links: [{ sender: "10.80.0.2", receiver: "10.80.0.1" }], builder: roots.offer().rdma.builder }, planted, job, member, t.signal, 1000, 0, () => {});
  assert.equal(staged.buildMs, 0);
  assert.equal(roots.has(image.sha256), true);
  assert.equal(roots.has(image.sha256, true), false);
  assert.equal(roots.acquire(image.sha256, randomUUID(), member, true), undefined);
  await assert.rejects(roots.stageImage(image, randomUUID(), member, t.signal), /the upload was accepted/, "the image is fetched");

  const provider = await providerFixture(t, { directory, roots, limits: { maxMemoryMiB: 2048, memoryBudgetMiB: 4096 }, startGuest: () => assert.fail("no guest may start on a planted root"),
    guestBackends: [wasmBackend, { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "a".repeat(64) }] });
  const refused = await provider.submit({ root: image });
  assert.equal(refused.refusal.name, "RootMissing");
  assert.equal((await stageGuestImage(provider.address, provider.token, randomUUID(), image, t.signal)).status, "failed", "the server asks for the image too");
});

test("a provider contacts public addresses only, checked on every connection", async () => {
  const none = {};
  for (const address of ["0.0.0.0", "10.1.2.3", "100.100.1.1", "127.0.0.1", "169.254.169.254", "172.20.0.1", "192.168.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fe80::1", "fd7a:115c:a1e0::1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2002:a00:1::1", "2001:db8::1", "registry.test"]) assert.equal(isPublicAddress(address, none), false, address);
  for (const address of ["8.8.8.8", "104.16.1.1", "2606:4700::1"]) assert.equal(isPublicAddress(address, none), true, address);
  const home = { en0: [{ cidr: "2600:1700:1:2::5/64", family: "IPv6" }, { cidr: "93.184.216.10/24", family: "IPv4" }] };
  assert.deepEqual(["2600:1700:1:2::9", "2600:1700:1:3::9", "93.184.216.34", "93.184.217.34"].map(address => isPublicAddress(address, home)), [false, true, false, true], "a neighbour with a global address is not public");

  // A name that answers with an internal address the second time is refused then.
  const answers = [[{ address: "8.8.8.8", family: 4 }], [{ address: "192.168.0.1", family: 4 }], [{ address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }]];
  const lookup = publicLookup((_host, _options, done) => done(null, answers.shift()));
  const ask = all => new Promise(resolve => lookup("rebind.test", { all }, (error, address) => resolve(error?.message ?? address)));
  assert.equal(await ask(false), "8.8.8.8");
  assert.match(await ask(false), /rebind\.test is not a public address/);
  assert.match(await ask(true), /not a public address/, "one internal address among several is enough");

  let connections = 0;
  const server = createServer(() => { connections++; }).listen(0, "127.0.0.1");
  await once(server, "listening");
  for (const host of ["127.0.0.1", "localhost", "[::1]", "2130706433"]) await assert.rejects(publicFetch(`https://${host}:${server.address().port}/`), /not a public address/, host);
  await assert.rejects(publicFetch("http://registry.test/"), /Only HTTPS/);
  assert.equal(connections, 0);
  server.close();
});

test("no answer of a registry's server ends the provider", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { key, cert } = await providerIdentity(directory);
  // Plain TLS, because Node's HTTP server refuses to send some of these.
  const server = createTlsServer({ key, cert }, socket => {
    socket.on("error", () => {}).once("data", request => {
      const status = /^GET \/(\d+) /.exec(request)[1];
      socket.end(`HTTP/1.1 ${status} X\r\n${status === "101" ? "connection: upgrade\r\nupgrade: x\r\n" : ""}content-length: 0\r\nconnection: close\r\n\r\n`);
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const local = (_host, { all }, done) => all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4);
  const fetch = fetchThrough(new Agent({ rejectUnauthorized: false }), local);
  const status = async code => (await fetch(`https://registry.test:${server.address().port}/${code}`, { signal: t.signal })).status;
  // An error outside the promise would fail this test as an uncaught exception.
  for (const code of [200, 204, 205, 304, 404, 599]) assert.equal(await status(code), code);
  for (const code of [101, 600, 999]) await assert.rejects(status(code), new RegExp(`registry\\.test answered with the invalid status ${code}`));
});

test("a registry's token comes from its own domain, and a slow registry is given up", async t => {
  const signal = t.signal, read = (fetch, options = {}) => openRegistryImage(image, { signal, fetch, ...options }).read("arm64");
  const asked = [];
  const challenge = realm => async (url, { headers }) => {
    asked.push([new URL(url).host, headers.authorization]);
    if (new URL(url).host !== "registry.test") return Response.json({ token: "INTERNAL" });
    return new Response("", { status: 401, headers: { "www-authenticate": `Bearer realm="${realm}"` } });
  };
  await assert.rejects(read(challenge("https://vault.corp.test/token")), /asks? only the registry's own domain/);
  assert.deepEqual(asked, [["registry.test", undefined]]);
  await assert.rejects(read(async url => new URL(url).host === "registry.test" ? challenge("https://auth.registry.test/token")(url, { headers: {} })
    : new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } })), /needs a login/, "a token service may not send the provider elsewhere");

  const patience = { silenceMs: 50, graceMs: 60_000, bytesPerSecond: 1000 };
  const body = pull => async () => new Response(new ReadableStream({ pull }));
  await assert.rejects(read(() => new Promise(() => {}), { patience }), /stopped answering/);
  await assert.rejects(read(body(() => new Promise(() => {})), { patience }), /stopped answering/);
  await assert.rejects(read(body(async stream => { await delay(10); stream.enqueue(new Uint8Array(1)); }), { patience: { silenceMs: 60_000, graceMs: 100, bytesPerSecond: 1000 } }), /too slowly/);
});

const architecture = process.arch === "x64" ? "amd64" : "arm64";
const layerSize = registry => registry.layers.reduce((sum, layer) => sum + layer.size, 0);
const files = (count, repeat = 1000) => Array.from({ length: count }, (_, index) => [{ path: `file-${index}`, data: `layer ${index}`.repeat(repeat) }]);
/** Timing for tests: long enough for a loopback reply, short enough to wait for. */
const quick = { searchMs: 2_000, holdMs: 200, silenceMs: 2_000, peerMs: 400, peerBytesPerSecond: 2 ** 30, abandonedMs: 50 };

/** Collects an image as a provider's store does, without the native guest that builds its root. */
async function collect(directory, store, image, signal) {
  const source = await store.source(image, signal), described = await source.read(architecture);
  await mkdir(directory, { recursive: true });
  using reserved = source.reserve(described.layers);
  await Promise.all(described.layers.map(async layer => {
    const path = join(directory, randomUUID());
    await source.layer({ ...layer, kind: "blobs" }, path, reserved);
    assert.equal(sha256(await readFile(path)), layer.sha256);
  }));
  return source.traffic;
}

/** Providers that serve each other over TLS, with one grant each. `peers(name, from)` is how `from` reaches one. */
async function neighbours(t, names, registry, options = {}) {
  const { open, directory } = await machine(t), started = {};
  for (const name of names) {
    const home = join(directory, `home-${name}`);
    await mkdir(home);
    const roots = await open(name, { shared: join(directory, `machine-${name}`), registryFetch: registry, ...options });
    const key = await providerIdentity(join(home, "identity"));
    started[name] = { roots, key, layers: join(directory, `machine-${name}`, "layers") };
  }
  for (const name of names) {
    const { roots, key } = started[name];
    // Each member's token is its ID here. The fixture checks it as the seed would.
    started[name].provider = await providerFixture(t, { directory: join(directory, `home-${name}`), roots, verify: token => {
      const owner = Object.values(started).find(member => sha256(member.key.id).slice(0, 43) === token);
      if (!owner) throw new MembershipError(401, "A current member grant is required");
      return owner.key.id;
    } });
    assert.equal(started[name].provider.key.id, key.id);
  }
  const token = key => sha256(key.id).slice(0, 43);
  const ask = (name, key, path, { grant = token(key), signal = t.signal } = {}) =>
    pinnedRequest(started[name].provider.address, path, { signal, headers: grant ? { authorization: `Bearer ${grant}` } : {} }, key);
  return { directory, started, ask, peer: (name, from) => ({ id: started[name].key.id, request: (path, signal) => ask(name, started[from].key, path, { signal }) }) };
}

test("one provider of a network fetches from the registry and the others copy from it", async t => {
  const registry = standInRegistry(files(5));
  let gate = Promise.resolve();
  const fetch = async (...args) => { await gate; return registry.fetch(...args); };
  const { directory, started, peer } = await neighbours(t, ["first", "second", "third"], fetch);
  const network = { second: { before: [peer("first", "second")], after: [peer("third", "second")] },
    third: { before: [peer("first", "third"), peer("second", "third")], after: [] } };
  const run = async name => collect(join(directory, `out-${name}`), await openImageLayers(started[name].layers, { room: () => 2 ** 30, fetch, network: async () => network[name] }), registry.image, t.signal);
  const forget = async name => { await rm(started[name].layers, { recursive: true }); await rm(join(directory, `out-${name}`), { recursive: true }); };

  const held = Promise.withResolvers();
  gate = held.promise;
  const both = Promise.all([run("second"), run("third")]);
  setTimeout(held.resolve, 100);
  for (const traffic of await both) assert.deepEqual([traffic.registry, traffic.peer > layerSize(registry)], [0, true]);
  const blobs = registry.requests.filter(request => request.host === "cdn.test").map(request => request.path);
  assert.equal(new Set(blobs).size, blobs.length, "two providers that want an image together cause one download of each file");
  assert.equal(registry.requests.filter(request => request.host === "auth.registry.test").length, 1);

  const before = registry.requests.length;
  await forget("second");
  network.second = { before: [], after: [peer("third", "second")] };
  assert.equal((await run("second")).registry, 0, "any provider that has the image serves it");
  assert.equal(registry.requests.length, before);
});

test("a member reads and fetches only what an image names, and only with its grant", async t => {
  const registry = standInRegistry(files(3)), other = standInRegistry(files(1, 50)), asked = [];
  const fetch = async (url, options) => { asked.push(String(url)); return registry.fetch(url, options); };
  const { started, ask } = await neighbours(t, ["holder", "member"], fetch);
  const { key } = started.member, { image } = registry;
  const path = (digest, { named = image, manifest = registry.manifest, fetching = true } = {}) =>
    `/v1/guest-images/${digest}?image=${named.image}&root=${named.sha256}&manifest=${manifest}${fetching ? "&fetch=1" : ""}`;
  const status = async (wanted, options) => {
    const response = await ask("holder", key, wanted, options);
    response.resume();
    await once(response, "close");
    return response.statusCode;
  };
  const layer = registry.layers[0].digest.slice(7);
  assert.equal(await status(path(image.sha256), { grant: "" }), 401);
  assert.equal(await status(path(image.sha256), { grant: "x".repeat(43) }), 401);
  assert.equal(await status(path(image.sha256), { grant: sha256(started.holder.key.id).slice(0, 43) }), 403, "another member's grant");
  assert.equal(await status(path(layer, { fetching: false })), 404);
  assert.deepEqual(asked, [], "nothing was fetched for them");

  assert.equal(await status(path(layer)), 200);
  assert.equal(await status(path(layer, { fetching: false })), 200);
  const requests = asked.length;
  assert.equal(await status(path("1".repeat(64))), 404, "a digest the image does not name");
  assert.equal(await status(path(other.layers[0].digest.slice(7), { manifest: other.manifest })), 404, "a manifest the image does not name");
  assert.equal(await status(path(layer, { named: { ...image, sha256: "2".repeat(64) } })), 502, "an image that does not exist");
  assert.equal(await status(path(layer, { named: { ...image, image: "192.168.0.1/a" } })), 400);
  assert.equal(await status("/v1/guest-images/..%2f..%2fidentity?" + path(layer).split("?")[1]), 400);
  assert.equal(asked.slice(requests).filter(url => url.includes("/blobs/")).length, 0);
});

test("a peer that stalls, trickles, forges or is off is given up, and the registry is used", async t => {
  const registry = standInRegistry(files(2)), directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-peer-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reply = (statusCode, body) => Object.assign(Readable.from(body), { statusCode, headers: {} });
  async function* trickle() { for (;;) { await delay(20); yield Buffer.from("x"); } }
  const peers = { busy: () => reply(202, []), trickles: () => reply(200, trickle()), silent: () => new Promise(() => {}),
    quiet: () => Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} }),
    forges: () => reply(200, [Buffer.from("forged")]), off: () => { throw new Error("the provider is off"); } };
  await Promise.all(Object.entries(peers).map(async ([name, request]) => {
    let asked = 0;
    const peer = { id: name, request: async (_path, signal) => {
      asked++;
      return abortable(async () => request(), signal);
    } };
    const store = await openImageLayers(join(directory, name), { room: () => 2 ** 30, fetch: registry.fetch, network: async () => ({ before: [peer], after: [] }), 
      // Silence alone ends the wait for one that says nothing, long before its time for the file is up.
      timing: { ...quick, searchMs: 300, ...(name === "silent" || name === "quiet" ? { silenceMs: 100, peerMs: 60_000 } : {}) } });
    const traffic = await collect(join(directory, `out-${name}`), store, registry.image, t.signal);
    assert.deepEqual([traffic.peer, traffic.registry > layerSize(registry)], [0, true], name);
    assert.ok(asked <= 3, `${name} was asked ${asked} times`);
  }));
});

test("a neighbour that switches protocols is passed over, on the first question and on a layer after the manifest", async t => {
  const registry = standInRegistry(files(2)), directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-peer-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { key, cert, id } = await providerIdentity(join(directory, "identity")), layers = registry.layers.map(layer => layer.digest.slice(7));
  for (const switches of [() => true, digest => layers.includes(digest)]) {
    const name = `always-${switches()}`, server = createTlsServer({ key, cert, minVersion: "TLSv1.3" }, socket => {
      socket.on("error", () => {}).once("data", request => {
        const digest = /^GET \/v1\/guest-images\/([0-9a-f]{64})/.exec(request)[1], body = registry.bytes(digest);
        if (switches(digest)) return socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n");
        socket.write(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`);
        socket.end(body);
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const address = { id, url: `https://127.0.0.1:${server.address().port}`, links: [] };
    const peer = { id, request: (path, signal) => pinnedRequest(address, path, { signal }, { key, cert }) };
    const store = await openImageLayers(join(directory, name), { room: () => 2 ** 30, fetch: registry.fetch, network: async () => ({ before: [peer], after: [] }), timing: { ...quick, silenceMs: 600_000, peerMs: 600_000 } });
    const traffic = await collect(join(directory, `out-${name}`), store, registry.image, t.signal);
    assert.deepEqual([traffic.peer > 0, traffic.registry >= layerSize(registry)], [name !== "always-true", true], name);
  }
});

test("a cancelled job stops waiting for a neighbour, even when the request ignores the cancellation", async t => {
  const registry = standInRegistry(files(1)), directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-peer-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reason = new Error("the job was cancelled");
  for (const when of ["search", "fetch"]) {
    const waiting = Promise.withResolvers(), late = Promise.withResolvers(), stop = new AbortController();
    const peer = { id: when, request: async path => {
      if (when === "fetch" && !path.includes("fetch=1")) return Object.assign(Readable.from([]), { statusCode: 404, headers: {} });
      waiting.resolve();
      return late.promise;
    } };
    const store = await openImageLayers(join(directory, when), { room: () => 2 ** 30, fetch: registry.fetch, network: async () => ({ before: [peer], after: [] }),
      timing: { ...quick, searchMs: 600_000, silenceMs: 600_000, peerMs: 600_000 } });
    const reading = (await store.source(registry.image, stop.signal)).read(architecture);
    await waiting.promise;
    stop.abort(reason);
    await assert.rejects(reading, reason, when);
    const response = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} });
    late.resolve(response);
    if (!response.destroyed) await once(response, "close");
  }
});

test("neighbours that only promise share one short wait, and one whose download goes on is waited for", async t => {
  const registry = standInRegistry(files(3, 20_000)), directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-peer-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const asked = [0, 0, 0], open = (name, options) => openImageLayers(join(directory, name), { room: () => 2 ** 30, fetch: registry.fetch, ...options });
  const promises = asked.map((_, index) => ({ id: `promises-${index}`, async request(path) {
    if (path.includes("fetch=1")) asked[index]++;
    // Numbers for a file whose size nobody knows yet prove nothing.
    return Object.assign(Readable.from([]), { statusCode: path.includes("fetch=1") ? 202 : 404, headers: { "fabric-image-received": String(asked[index]) } });
  } }));
  const impatient = await open("impatient", { network: async () => ({ before: promises, after: [] }), timing: { ...quick, silenceMs: 1_500, peerMs: 6_000 } });
  assert.equal((await collect(join(directory, "out"), impatient, registry.image, t.signal)).peer, 0);
  // It is asked again after a second, and its time is up before the third question.
  assert.ok(asked[0] <= 2 && !asked[1] && !asked[2], `the first one used up the time of all: ${asked}`);

  // The holder's registry sends each layer in pieces, for longer than the other provider waits without news. The holder
  // downloads only two at a time for others, so the third shows no bytes of its own for as long.
  const pieces = 8, layers = registry.layers.map(layer => layer.digest.slice(7));
  const slowly = async (url, options) => !layers.some(layer => String(url).includes(`cdn.test/blobs/sha256:${layer}`)) ? registry.fetch(url, options) : new Response(new ReadableStream({
    async start(controller) {
      const body = registry.bytes(/sha256:([0-9a-f]{64})/.exec(url)[1]);
      for (let piece = 0; piece < pieces; piece++) {
        await delay(400);
        controller.enqueue(new Uint8Array(body.subarray(Math.floor(piece * body.length / pieces), Math.floor((piece + 1) * body.length / pieces))));
      }
      controller.close();
    },
  }));
  const holder = await open("holder", { fetch: slowly, timing: { ...quick, abandonedMs: 600_000 } });
  const server = createHttpServer((request, response) => { void holder.serve(request, response, new URL(request.url, "http://x").pathname, member); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const peer = { id: "holder", request: async (path, signal) => {
    const outgoing = requestHttp({ port: server.address().port, path, signal }).end();
    return (await once(outgoing, "response"))[0];
  } };
  const patient = await open("patient", { fetch: () => assert.fail("the holder has it"), network: async () => ({ before: [peer], after: [] }), timing: { ...quick, silenceMs: 2_500, peerMs: 600_000 } });
  assert.deepEqual((await collect(join(directory, "out-patient"), patient, registry.image, t.signal)).registry, 0);
});

test("a layer that goes on past its named size is cut off", async t => {
  const registry = standInRegistry(files(1)), directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-peer-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const layer = registry.layers[0].digest.slice(7), chunk = 65_536, chunks = 1_000;
  let sent = 0;
  // It ends at last, so that a missing limit fails this test instead of filling the disk.
  const endless = function* () { for (sent = 0; sent < chunks; sent++) yield Buffer.alloc(chunk); };
  const fetch = async (url, options) => String(url).includes(`cdn.test/blobs/sha256:${layer}`) ? new Response(ReadableStream.from(endless())) : registry.fetch(url, options);
  const store = await openImageLayers(join(directory, "store"), { room: () => 2 ** 30, fetch });
  await assert.rejects(collect(join(directory, "out"), store, registry.image, t.signal), /sent more bytes than sha256:/);
  assert.ok(sent < chunks / 10, `${sent} chunks were taken`);
  assert.deepEqual((await readdir(join(directory, "store"))).filter(name => name.includes(layer) || name.includes("partial")), []);

  // A neighbour is held to the size in the manifest too, and then the registry is used.
  const peer = { id: "endless", request: async path => Object.assign(Readable.from(path.includes(layer) ? endless() : [registry.bytes(/([0-9a-f]{64})\?/.exec(path)[1])]), { statusCode: 200, headers: {} }) };
  const other = await openImageLayers(join(directory, "other"), { room: () => 2 ** 30, fetch: registry.fetch, network: async () => ({ before: [peer], after: [] }), timing: quick });
  assert.ok((await collect(join(directory, "out-other"), other, registry.image, t.signal)).registry >= layerSize(registry));
  assert.ok(sent < chunks / 10, `${sent} chunks were taken`);
});

test("a download that waits can be cancelled, and one slow registry holds up neither other images nor uploads", async t => {
  const registry = standInRegistry(files(2)), { open, directory } = await machine(t);
  const slow = { image: "slow.test/team/tool", sha256: "5".repeat(64) }, stop = new AbortController(), started = [];
  const fetch = async (url, options) => {
    if (new URL(url).host !== "slow.test") return registry.fetch(url, options);
    started.push(url);
    return abortable(() => new Promise(() => {}), options.signal);
  };
  const store = await openImageLayers(join(directory, "store"), { room: () => 2 ** 30, fetch });
  const reading = Array.from({ length: 4 }, async (_, index) => (await store.source({ ...slow, sha256: String(index).repeat(64) }, stop.signal)).read(architecture));
  const waiting = new AbortController(), reason = new Error("the job was cancelled");
  while (started.length < 3) await delay(1);
  const queued = (await store.source({ ...slow, sha256: "9".repeat(64) }, waiting.signal)).read(architecture);
  await delay(20);
  waiting.abort(reason);
  await assert.rejects(queued, reason);
  assert.equal(started.length, 3, "one registry gets three places, and the fourth download waits");
  assert.ok((await collect(join(directory, "out"), store, registry.image, t.signal)).registry > 0, "another registry has its own");

  const roots = await open("one", { registryFetch: fetch, workDisks: { allocate: receives } });
  const staging = roots.stageImage(slow, randomUUID(), member, stop.signal);
  while (started.length < 4) await delay(1);
  await assert.rejects(roots.stage(request, upload, randomUUID(), member, t.signal, () => {}), reached, "an upload does not wait for it");
  stop.abort(reason);
  await Promise.all([...reading, staging].map(ended => assert.rejects(ended, reason)));
});

test("slow downloads for other providers leave places for the provider's own jobs", async t => {
  const registry = standInRegistry(files(2)), directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-peer-"))), started = [];
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await openImageLayers(join(directory, "store"), { room: () => 2 ** 30, timing: { ...quick, holdMs: 50, abandonedMs: 600_000 }, fetch: async (url, options) => {
    const { host } = new URL(url);
    if (!host.startsWith("slow")) return registry.fetch(url, options);
    started.push(host);
    return abortable(() => new Promise(() => {}), options.signal);
  } });
  const server = createHttpServer((request, response) => { void store.serve(request, response, new URL(request.url, "http://x").pathname, member); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const asked = ["slow-a.test", "slow-b.test"].flatMap((host, first) => Array.from({ length: 4 }, async (_, index) => {
    const digest = String(first * 4 + index).repeat(64);
    return (await fetch(`http://127.0.0.1:${server.address().port}/v1/guest-images/${digest}?image=${host}/tool&root=${digest}&manifest=${digest}&fetch=1`)).status;
  }));
  assert.deepEqual(await Promise.all(asked), Array(8).fill(202));
  const from = host => started.filter(name => name === host).length;
  assert.deepEqual([from("slow-a.test"), from("slow-b.test")].sort(), [1, 2], "others get three places, and two of one registry");

  assert.ok((await collect(join(directory, "out"), store, registry.image, t.signal)).registry > 0, "an image of the provider's own job arrives");
  // Its own job also gets a place at the registry that others keep busy.
  const busy = from("slow-a.test") === 2 ? "slow-a.test" : "slow-b.test", stop = new AbortController(), reason = new Error("the job was cancelled");
  const own = (await store.source({ image: `${busy}/tool`, sha256: "9".repeat(64) }, stop.signal)).read(architecture);
  while (from(busy) < 3) await delay(1, undefined, { signal: t.signal });
  stop.abort(reason);
  await assert.rejects(own, reason);
  store.close();
});

test("an unfinished download of a provider that ended goes, even when its process number is in use", async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-peer-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const partial = started => `.${process.pid}.${started}.${randomUUID()}.partial`, running = partial(startOf(process.pid));
  for (const name of [running, partial("0".repeat(16))]) await writeFile(join(directory, name), "part");
  await openImageLayers(directory, { room: () => 2 ** 30 });
  assert.deepEqual(await readdir(directory), [running]);
});

test("a download for others ends when nobody asks for it any more", async t => {
  const registry = standInRegistry(files(1)), directory = await realpath(await mkdtemp(join(tmpdir(), "fabric-peer-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ended = Promise.withResolvers();
  const store = await openImageLayers(directory, { room: () => 2 ** 30, timing: quick, fetch: async (_url, { signal }) => {
    signal.addEventListener("abort", () => ended.resolve(signal.reason.message), { once: true });
    return abortable(() => new Promise(() => {}), signal);
  } });
  const server = createHttpServer((request, response) => { void store.serve(request, response, new URL(request.url, "http://x").pathname, member); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { image } = registry;
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/guest-images/${image.sha256}?image=${image.image}&root=${image.sha256}&manifest=${image.sha256}&fetch=1`);
  assert.equal(response.status, 202);
  assert.match(await ended.promise, /Nobody waits for it any more/);
});

test("a kept layer that changed on disk is fetched again, once", async t => {
  const registry = standInRegistry(files(2)), { open, shared } = await machine(t);
  // Reaching the builder's disk means that every layer unpacked.
  const roots = await open("one", { registryFetch: registry.fetch, workDisks: { allocate: receives } });
  const stage = () => roots.stageImage(registry.image, randomUUID(), member, t.signal);
  await assert.rejects(stage(), reached);
  const [first] = registry.layers, path = join(shared, "layers", first.digest.slice(7));
  const downloads = () => registry.requests.filter(request => request.host === "cdn.test" && request.path.endsWith(first.digest)).length;
  assert.equal(downloads(), 1);
  await rm(path);
  await writeFile(path, Buffer.alloc(first.size));
  await assert.rejects(stage(), reached);
  assert.equal(downloads(), 2);
  assert.equal(sha256(await readFile(path)), first.digest.slice(7));
  const manifest = join(shared, "layers", registry.manifest);
  await writeFile(manifest, "damaged");
  await assert.rejects(stage(), reached, "a manifest too");
  assert.equal(sha256(await readFile(manifest)), registry.manifest);

  // An image that is wrong in itself is not downloaded over and over.
  const wrong = standInRegistry([[{ path: "../escape", data: "x" }]]), other = await open("two", { shared: `${shared}-two`, registryFetch: wrong.fetch });
  await assert.rejects(other.stageImage(wrong.image, randomUUID(), member, t.signal), /unsafe entry name/);
  assert.equal(wrong.requests.filter(request => request.path.endsWith(wrong.layers[0].digest)).length, 2, "one request and its redirect");
});

test("a layer is on disk before it gets its name", async t => {
  const registry = standInRegistry(files(1)), { directory } = await machine(t), events = [];
  const probe = await fsp.open(join(directory, "probe"), "w"), { sync } = Object.getPrototypeOf(probe), prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const { rename } = fsp;
  t.mock.method(prototype, "sync", function () { events.push("sync"); return sync.call(this); });
  t.mock.method(fsp, "rename", (from, to) => { events.push("rename"); return rename(from, to); });
  syncBuiltinESMExports();
  try {
    await collect(join(directory, "out"), await openImageLayers(join(directory, "store"), { room: () => 2 ** 30, fetch: registry.fetch }), registry.image, t.signal);
  } finally {
    fsp.rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(events, Array(4).fill(["sync", "rename"]).flat());
});

test("layers reserve their space together, and a declared size evicts nothing for another provider", async t => {
  const registry = standInRegistry(Array.from({ length: 3 }, (_, index) => [{ path: `f${index}`, data: "x".repeat(2 ** 20) + index }]), { compression: () => "none" });
  const { directory } = await machine(t), store = join(directory, "store");
  const used = path => existsSync(path) ? readdirSync(path).reduce((sum, name) => sum + (lstatSync(join(path, name), { throwIfNoEntry: false })?.blocks ?? 0) * 512, 0) : 0;
  const total = 2 * registry.layers[0].size + 2 ** 16;
  const tight = await openImageLayers(store, { room: () => total - used(store), fetch: registry.fetch });
  await assert.rejects(collect(join(directory, "out"), tight, registry.image, t.signal), /layers need \d+ bytes of disk space/);
  assert.ok(!registry.requests.some(request => registry.layers.some(layer => request.path.endsWith(layer.digest))), "three layers that fit one by one but not together are not started");

  const provider = await openGuestRoots(join(directory, "provider"), nativeOptions, { floor: 0, registryFetch: registry.fetch,
    freeBytes: () => total - used(join(directory, "provider", "layers")) });
  assert.match(await provider.stageImage(registry.image, randomUUID(), member, t.signal), /layers need \d+ bytes of disk space/);
  assert.ok(!registry.requests.some(request => registry.layers.some(layer => request.path.endsWith(layer.digest))), "nor by a provider that stages a job");

  // The space is promised while the layers arrive, so a work disk or an upload cannot take it.
  const roomy = await openImageLayers(join(directory, "roomy"), { room: () => 2 ** 30, fetch: registry.fetch });
  const source = await roomy.source(registry.image, t.signal), { layers } = await source.read(architecture);
  const reserved = source.reserve(layers);
  assert.equal(roomy.pendingBytes(), layerSize(registry));
  await source.layer({ ...layers[0], kind: "blobs" }, join(directory, "layer"), reserved);
  assert.equal(roomy.pendingBytes(), layerSize(registry) - layers[0].bytes);
  reserved[Symbol.dispose]();
  assert.equal(roomy.pendingBytes(), 0);

  // An image whose layer would fit if the kept ones went, asked for by another provider.
  const kept = readdirSync(join(directory, "roomy")).sort(), wide = standInRegistry(files(1));
  const huge = Buffer.from(JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${"a".repeat(64)}`, size: 10 }, layers: [
    { digest: `sha256:${"b".repeat(64)}`, size: 2 ** 30 + 4096 }, { digest: `sha256:${"c".repeat(64)}`, size: 17 * 2 ** 30 }] }));
  const image = { image: wide.image.image, sha256: sha256(huge) };
  // It holds each request until the answer is final, however busy this host is.
  const serving = await openImageLayers(join(directory, "roomy"), { room: () => 2 ** 30, timing: { ...quick, holdMs: 60_000 }, fetch: async () => new Response(huge) });
  const server = createHttpServer((request, response) => { void serving.serve(request, response, new URL(request.url, "http://x").pathname, member); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const ask = digest => fetch(`http://127.0.0.1:${server.address().port}/v1/guest-images/${digest}?image=${image.image}&root=${image.sha256}&manifest=${image.sha256}&fetch=1`);
  assert.equal((await ask("b".repeat(64))).status, 502);
  assert.equal((await ask("c".repeat(64))).status, 404);
  assert.deepEqual(readdirSync(join(directory, "roomy")).sort(), [...kept, image.sha256].sort());
});

test("every provider finds the same order of its network, without the tailnet", () => {
  const id = letter => `SHA256:${letter.repeat(64)}`;
  const provider = (letter, ...links) => ({ id: id(letter), url: `https://${links[0].address}:1`,
    links: links.map(({ address, ...link }) => ({ ...link, url: `https://${address}:1` })) });
  const lan = (host, mbps = 10_000) => ({ address: `192.168.0.${host}`, prefix: 24, mbps });
  const tail = host => ({ address: `100.90.0.${host}`, prefix: 10, mbps: null });
  const members = { a: [lan(1, null), tail(1)], b: [lan(2), tail(2)], c: [lan(3), tail(3)], d: [{ address: "10.10.10.10", prefix: 24, mbps: 25_000 }, tail(4)] };
  const all = Object.entries(members).map(([letter, links]) => provider(letter, ...links));
  const order = letter => {
    const { before, after } = imagePeers({ id: id(letter), links: members[letter] }, all, () => {});
    return [before, after].map(peers => peers.map(peer => peer.id.at(-1)).join(""));
  };
  assert.deepEqual(["a", "b", "c", "d"].map(order), [["bc", ""], ["", "ca"], ["b", "a"], ["", ""]]);
});

test("a job runs an image its provider fetched, and a second provider on the machine runs it without a download", {
  skip: native.available ? false : native.reason, timeout: 120_000,
}, async t => {
  const { directory, open, stored } = await machine(t);
  const size = registry => registry.layers.reduce((sum, layer) => sum + layer.size, 0);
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
        booted.push((await stat(job.root.image)).ino);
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
  assert.ok(staged.fetched.bytes > size(registry), "the layers and the documents that name them");
  assert.equal(receipt.sha256, registry.image.sha256);
  assert.equal(receipt.cache, "miss");
  assert.deepEqual((await run(first)).staged, { status: "ready" }, "a repeat prepares nothing");

  const second = await start("two", () => assert.fail("the second provider downloads nothing"));
  const reused = await run(second);
  assert.deepEqual(reused.staged, { status: "ready" });
  assert.equal(reused.receipt.cache, "hit");
  assert.equal(new Set(booted).size, 1, "both providers boot the same file");
  assert.deepEqual([(await stored("one")), (await stored("two")), await stored("shared")], [[], [], [registry.image.sha256]], "and no job left a hold on it");
});
