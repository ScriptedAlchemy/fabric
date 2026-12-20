import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { guestArchitecture } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import { membershipClient, redeemInvite } from "@fabric/client/discovery-enrollment";
import { PeerSessions } from "@fabric/peer";
import { createJobServer } from "@fabric/provider/job-server";
import { computeMembership } from "@fabric/provider/membership-service";
import { MemberStore, MembershipError } from "@fabric/provider/membership-store";
import { providerIdentity, readProviderIdentity } from "@fabric/provider/provider-identity";
import { needsFederationBuild } from "../../../test/built-checkout.mjs";
import { jobReceipt } from "../../../scripts/job-receipt.mjs";
import { activityJobLimit, activityPath, fleetActivity, parseActivity, readActivity, sourceActivity } from "../src/activity.ts";
import { mainModule } from "../src/build-dir.ts";
import { runFleet } from "../src/fleet.ts";
import { history } from "../src/jobs.ts";
import { parseProviderOptions } from "../src/provider-options.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

const direct = async address => address;
const decode = text => membershipWire.document(Buffer.from(text));
const hash = "a".repeat(64);
const privateWords = ["secret-program", "secret reason", "secret-workload", "secret problem", "secret-terminal", "/secret/receipt", "secret-session"];
const wasm = { kind: "wasm", cost: "emulated", wasmKernel: hash, jit: false };

const stacks = new WeakMap();
function deferCleanup(t, step) {
  let stack = stacks.get(t);
  if (!stack) {
    stacks.set(t, stack = new AsyncDisposableStack());
    t.after(() => stack.disposeAsync());
  }
  stack.defer(step);
}

async function provider(t, home, name, verify, authority) {
  const key = await providerIdentity(home);
  const viewers = new Set();
  const guest = { ran: false, release: Promise.withResolvers() };
  let address, server;
  const membership = computeMembership({ id: key.id, authority, verify: (token, scope) => verify(key, token, scope), address: () => address,
    activity: { viewers, read: () => readActivity(home) },
    offer: () => ({ provider: key.id, freeCores: server.freeCores(), freeSlots: server.freeSlots(), freeMemoryMiB: server.freeMemoryMiB(),
      freeGuestBudgetMiB: server.freeGuestBudgetMiB(), at: Date.now() }),
    capabilities: () => ({ schema: 1, id: key.id, name, host: createHash("sha256").update(key.id).digest("hex"), platform: process.platform, architecture: guestArchitecture(process.arch), workspaces: [],
      release: { name: `fabric_${hash}`, publisher: key.id, version: "0.0.0", artifactManifest: hash },
      backends: [wasm], unavailable: [], limits: { cores: 2, capacitySlots: 2, maxGuestMemoryMiB: 1024, maxSeconds: 10 } }),
  });
  server = createJobServer({ membership, providerId: key.id, readAvailableMemoryMiB: () => 65_536, guestBackends: [wasm],
    limits: { maxCpus: 2, maxMemoryMiB: 1024, concurrency: 2, maxSeconds: 10 },
    tls: { cert: key.cert, key: key.key, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" },
    async startGuest(job, { onEvent, signal }) {
      onEvent({ type: "booted" });
      guest.ran = true;
      await Promise.race([guest.release.promise, once(signal, "abort")]);
      return { exitCode: 0, stdout: "", stderr: "", timing: { bootMs: 1, execMs: 2, stopMs: 1 },
        placement: { mode: "local", guest: { onlineCpus: job.cpus, online: "0", linuxMemTotalMiB: 48 } } };
    } });
  const peers = new PeerSessions({ key, localLinks: [], provider: key.id, admit: async () => true,
    handle: (session, frame, body, signal) => server.handlePeer(session, frame, body, signal) });
  server.on("upgrade", (request, socket, head) => { void peers.accept(request, socket, head); });
  const close = async () => {
    if (!server.listening) return;
    guest.release.resolve();
    peers.close();
    server.cancelJobs();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  };
  deferCleanup(t, close);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  address = { id: key.id, url: `https://127.0.0.1:${server.address().port}` };
  return { home, key, address, viewers, guest, close };
}

async function enrollment(t) {
  const dir = await mkdtemp(join(tmpdir(), "fabric-activity-"));
  deferCleanup(t, () => rm(dir, { recursive: true, force: true }));
  const seedHome = join(dir, "seed");
  const seedKey = await providerIdentity(seedHome);
  const authority = await MemberStore.open(join(seedHome, "authority.json"), seedKey.id, "fixture");
  const seed = await provider(t, seedHome, "seed", (key, token, scope) => authority.verify(token, key.id, scope), authority);
  async function member(name) {
    let client;
    const peer = await provider(t, join(dir, name), name, (_key, token, scope) =>
      client.check(token, scope).catch(error => { throw new MembershipError(error.status ?? 503, "Authority refused grant"); }));
    const invite = { seed: seed.address, fabricName: "fixture", code: await authority.invite(["guest-jobs"]) };
    const access = await redeemInvite(invite, seed.address, peer.address, name, peer.key);
    client = membershipClient(access, direct, peer.key);
    return { ...peer, client, access, viewer: { client, key: peer.key } };
  }
  return { seed, authority, member };
}

async function get(target, path, token, key) {
  const response = await pinnedRequest(target, path, { headers: token ? { authorization: `Bearer ${token}` } : {} }, key);
  return { status: response.statusCode, headers: response.headers, body: (await readMembershipBody(response, 1 << 20)).toString() };
}

async function control(t, { home, address, access }, seed) {
  const socket = createServer((request, response) => {
    response.end(request.method === "GET" && request.url === "/" ? JSON.stringify({ self: address,
      enrollment: { schema: 1, fabricName: "fixture", seed, access: access.access } }) : "{}");
  });
  deferCleanup(t, () => socket[Symbol.asyncDispose]());
  socket.listen(join(home, "control.sock"));
  await once(socket, "listening");
}

async function activeJob(t, home, providers = []) {
  const store = await history(home);
  const done = Promise.withResolvers();
  const started = Promise.withResolvers();
  const tracked = store.track({ program: "secret-program", placement: "secret-session", reason: "secret reason", workload: "secret-workload", terminal: "secret-terminal", mode: "fleet" },
    AbortSignal.any([]), async job => {
      job.update({ state: "running", placement: "secret-session", providers, problem: "secret problem", receipt: { path: "/secret/receipt" }, refusals: ["secret reason"] });
      job.output(Buffer.from("secret-program log line\n"));
      started.resolve(job.id);
      await done.promise;
      job.exited(0);
      return 0;
    });
  let finished;
  const finish = () => finished ??= (async () => {
    done.resolve();
    await tracked;
    store[Symbol.dispose]();
  })();
  deferCleanup(t, finish);
  return { id: await started.promise, finish };
}

async function readings(viewer, options) {
  return new Map((await sourceActivity(viewer, options)).map(result => [result.source, result]));
}

function rows(home, entries) {
  const db = new DatabaseSync(join(home, "jobs.sqlite"));
  try {
    const insert = db.prepare("INSERT INTO jobs(id,owner,started,details) VALUES (?,?,?,?)");
    for (const { owner = process.pid, ...job } of entries) insert.run(job.id, owner, job.started, JSON.stringify(job));
  } finally { db.close(); }
}

test("a listed viewer reads a seed's and a joined provider's active jobs, and nothing private", async t => {
  const { seed, member } = await enrollment(t);
  const source = await member("source");
  const viewer = await member("viewer");
  seed.viewers.add(viewer.key.id);
  source.viewers.add(viewer.key.id);
  const stranger = (await providerIdentity(join(seed.home, "stranger"))).id;
  const job = await activeJob(t, seed.home, [source.key.id, stranger]);
  const finished = await activeJob(t, seed.home, [source.key.id]);
  await finished.finish();
  const joined = await activeJob(t, source.home);

  const before = Date.now();
  const results = await readings(viewer.viewer);
  assert.deepEqual([...results.keys()].sort(), [seed.key.id, source.key.id].sort(), "the viewer asks every other enrolled provider and never itself");
  const fromSeed = results.get(seed.key.id);
  const fromSource = results.get(source.key.id);
  assert.equal(fromSeed.state, "current");
  assert.ok(fromSeed.observedAt >= before);
  assert.deepEqual(fromSeed.activity.jobs.map(({ ageMs, ...rest }) => rest), [{ id: job.id, state: "running", providers: [source.key.id] }],
    "an ID that names no enrolled provider is not shown as a machine");
  assert.deepEqual(fromSource.activity.jobs[0].providers, []);
  assert.equal(fromSeed.activity.active, 1);
  assert.ok(fromSeed.activity.jobs[0].ageMs >= 0);
  assert.deepEqual(fromSource.activity.jobs.map(entry => entry.id), [joined.id]);

  const token = await viewer.client.grant(seed.key.id, "guest-jobs");
  const reply = await get(seed.address, activityPath, token, viewer.key);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers["cache-control"], "no-store");
  for (const word of privateWords) assert.ok(!reply.body.includes(word), `the summary must not carry ${word}`);
  const [sent] = decode(reply.body).jobs;
  assert.deepEqual(Object.keys(sent).sort(), ["ageMs", "id", "providers", "state"]);
  assert.deepEqual(sent.providers, [source.key.id, stranger]);

  await job.finish();
  assert.deepEqual((await readings(viewer.viewer)).get(seed.key.id).activity.jobs, [], "a finished job leaves the next reading");
});

test("an enrolled member the source did not list gets the answer an unknown path gets", async t => {
  const { seed, member } = await enrollment(t);
  const viewer = await member("viewer");
  const other = await member("other");
  seed.viewers.add(viewer.key.id);
  await activeJob(t, seed.home);
  const token = await other.client.grant(seed.key.id, "guest-jobs");
  const refused = await get(seed.address, activityPath, token, other.key);
  const unknown = await get(seed.address, "/v1/membership/absent", token, other.key);
  assert.equal(refused.status, 404);
  assert.equal(refused.body.replaceAll(activityPath, "/v1/membership/absent"), unknown.body);
  assert.deepEqual((await readings(other.viewer)).get(seed.key.id), { source: seed.key.id, state: "unshared" });
  assert.deepEqual((await readings(viewer.viewer)).get(other.key.id), { source: other.key.id, state: "unshared" });

  const discovery = await get(seed.address, "/v1/membership/view", await other.client.grant(seed.key.id, "discovery"), other.key);
  assert.equal(discovery.status, 200);
  assert.deepEqual(Object.keys(decode(discovery.body)).sort(), ["capabilities", "offer"]);
  assert.ok(!/activity|viewer|jobs/i.test(discovery.body), "discovery must not say that activity is shared, or with whom");
});

test("activity needs the listed viewer's own TLS key and its own current grant", async t => {
  const { seed, member } = await enrollment(t);
  const source = await member("source");
  const viewer = await member("viewer");
  const other = await member("other");
  seed.viewers.add(viewer.key.id);
  source.viewers.add(viewer.key.id);
  await activeJob(t, seed.home);
  await activeJob(t, source.home);
  for (const target of [seed, source]) {
    const grant = await viewer.client.grant(target.key.id, "guest-jobs");
    const foreign = await other.client.grant(target.key.id, "guest-jobs");
    assert.equal((await get(target.address, activityPath, grant, viewer.key)).status, 200);
    assert.equal((await get(target.address, activityPath, grant, other.key)).status, 404, "a copied grant on another member's key");
    assert.equal((await get(target.address, activityPath, grant)).status, 404, "a copied grant without a client certificate");
    assert.equal((await get(target.address, activityPath, foreign, viewer.key)).status, 403, "another member's grant on the viewer's key");
    assert.equal((await get(target.address, activityPath, undefined, viewer.key)).status, 401, "no grant");
    assert.equal((await get(target.address, activityPath, "A".repeat(43), viewer.key)).status, 401, "a forged grant");
    const elsewhere = await viewer.client.grant(target === seed ? source.key.id : seed.key.id, "guest-jobs");
    assert.equal((await get(target.address, activityPath, elsewhere, viewer.key)).status, 401, "a grant for another audience");
    assert.equal((await get(target.address, activityPath, await viewer.client.grant(target.key.id, "discovery"), viewer.key)).status, 401, "a discovery grant");
    const posted = await pinnedRequest(target.address, activityPath, { method: "POST", headers: { authorization: `Bearer ${grant}` } }, viewer.key);
    posted.resume();
    assert.equal(posted.statusCode, 404, "the route only reads");
  }
});

test("revoking a viewer's membership ends its access at once, with a grant it already holds", async t => {
  const { seed, authority, member } = await enrollment(t);
  const source = await member("source");
  const viewer = await member("viewer");
  seed.viewers.add(viewer.key.id);
  source.viewers.add(viewer.key.id);
  await activeJob(t, seed.home);
  await activeJob(t, source.home);
  const held = [await viewer.client.grant(seed.key.id, "guest-jobs"), await viewer.client.grant(source.key.id, "guest-jobs")];
  assert.deepEqual([...(await readings(viewer.viewer)).values()].map(result => result.state), ["current", "current"]);

  assert.equal(await authority.revoke(viewer.key.id), true);
  assert.equal((await get(seed.address, activityPath, held[0], viewer.key)).status, 401);
  assert.equal((await get(source.address, activityPath, held[1], viewer.key)).status, 401);
  await assert.rejects(sourceActivity(viewer.viewer), { status: 401 },
    "the authority no longer lists providers for a revoked viewer, so there is no reading to return");
});

test("a source that revokes nothing but loses its authority fails closed", async t => {
  const { seed, member } = await enrollment(t);
  const source = await member("source");
  const viewer = await member("viewer");
  source.viewers.add(viewer.key.id);
  await activeJob(t, source.home);
  const held = await viewer.client.grant(source.key.id, "guest-jobs");
  assert.equal((await get(source.address, activityPath, held, viewer.key)).status, 200);
  await seed.close();
  const reply = await get(source.address, activityPath, held, viewer.key);
  assert.equal(reply.status, 503, "a joined source that cannot check the grant shows nothing");
  assert.ok(!reply.body.includes("jobs"));
});

test("a source without a job history says so, and an unreadable one is unavailable without saying why", async t => {
  const { seed, member } = await enrollment(t);
  const viewer = await member("viewer");
  seed.viewers.add(viewer.key.id);
  const before = await readdir(seed.home);
  const absent = (await readings(viewer.viewer)).get(seed.key.id);
  assert.equal(absent.state, "current");
  assert.deepEqual(absent.activity, { at: absent.activity.at, history: "absent" });
  assert.deepEqual(await readdir(seed.home), before, "a reading creates no history");

  await mkdir(join(seed.home, "jobs.sqlite"));
  const reply = await get(seed.address, activityPath, await viewer.client.grant(seed.key.id, "guest-jobs"), viewer.key);
  assert.equal(reply.status, 503);
  assert.ok(!reply.body.includes(seed.home) && !reply.body.includes("job database"), reply.body);
  assert.deepEqual((await readings(viewer.viewer)).get(seed.key.id), { source: seed.key.id, state: "unavailable", why: "Activity is unavailable" });
});

test("a source that stops answering is unavailable and its last reading is not repeated", async t => {
  const { seed, member } = await enrollment(t);
  const source = await member("source");
  const viewer = await member("viewer");
  seed.viewers.add(viewer.key.id);
  source.viewers.add(viewer.key.id);
  await activeJob(t, seed.home);
  await activeJob(t, source.home);
  assert.deepEqual([...(await readings(viewer.viewer)).values()].map(result => result.state), ["current", "current"]);

  await source.close();
  const second = await readings(viewer.viewer);
  assert.equal(second.get(seed.key.id).state, "current");
  assert.deepEqual(second.get(source.key.id), { source: source.key.id, state: "unavailable", why: "Could not reach the provider" },
    "the reason names no address");
  await seed.close();
  await assert.rejects(sourceActivity(viewer.viewer), "without the authority there is no list of sources to report on");
});

test("the summary is bounded and keeps only provider IDs", async t => {
  const home = await mkdtemp(join(tmpdir(), "fabric-activity-bounds-"));
  deferCleanup(t, () => rm(home, { recursive: true, force: true }));
  (await history(home))[Symbol.dispose]();
  const now = Date.now();
  const ids = Array.from({ length: 12 }, (_, index) => `SHA256:${index.toString(16).repeat(64)}`);
  const common = { program: "secret-program", reason: "secret reason", workload: "secret-workload", placement: "/secret/path" };
  const many = Array.from({ length: activityJobLimit + 6 }, (_, index) =>
    ({ ...common, id: randomUUID(), started: now - 1000 - index, state: "running", providers: ids }));
  const newest = { ...common, id: randomUUID(), started: now, state: "refused", providers: ["local provider", "/secret/path", ids[3], "SHA256:abc"] };
  rows(home, [...many, newest,
    { ...common, id: randomUUID(), started: now, state: "succeeded", finished: now, providers: [ids[0]] },
    { ...common, id: randomUUID(), started: now, state: "running", providers: [ids[0]], owner: 2 ** 22 + 1, ownerStart: "gone" },
    { ...common, id: "not-a-job-id", started: now, state: "running", providers: [ids[0]] },
    { ...common, id: "j".repeat(128), started: now, state: "running", providers: [ids[0]] },
    { ...common, id: randomUUID(), started: now - 1, state: "running", providers: { path: "/secret/path" } }]);

  const activity = await readActivity(home);
  assert.equal(activity.history, "present");
  assert.equal(activity.active, activityJobLimit + 8, "every unfinished job with a live owner and a history job ID is counted");
  assert.equal(activity.jobs.length, activityJobLimit);
  assert.deepEqual(activity.jobs[0], { id: newest.id, state: "active", ageMs: activity.jobs[0].ageMs, providers: [ids[3]] });
  assert.deepEqual(activity.jobs[1].providers, []);
  assert.deepEqual(activity.jobs[2].providers, ids.slice(0, 8));
  assert.deepEqual(activity.jobs.slice(2).map(job => job.id), many.slice(0, activityJobLimit - 2).map(job => job.id), "newest first");
  const wire = JSON.stringify(activity);
  assert.ok(Buffer.byteLength(wire) <= 64 * 1024, "the largest summary fits one membership document");
  assert.ok(!wire.includes("secret"));
  assert.deepEqual(parseActivity(decode(wire)), activity);
});

test("a viewer refuses a reply that carries more than the summary", () => {
  const job = { id: randomUUID(), state: "running", ageMs: 1, providers: [`SHA256:${hash}`] };
  const present = { at: 1, history: "present", active: 1, jobs: [job] };
  assert.deepEqual(parseActivity(present), present);
  assert.deepEqual(parseActivity({ at: 1, history: "absent" }), { at: 1, history: "absent" });
  for (const bad of [
    { ...present, jobs: [{ ...job, program: "secret-program" }] },
    { ...present, jobs: [{ ...job, state: "succeeded" }] },
    { ...present, jobs: [{ ...job, providers: ["studio"] }] },
    { ...present, jobs: [{ ...job, providers: Array(9).fill(`SHA256:${hash}`) }] },
    { ...present, jobs: [{ ...job, providers: `SHA256:${hash}` }] },
    { ...present, jobs: [{ id: job.id, state: job.state, ageMs: 1, placement: ["studio"] }] },
    { ...present, jobs: [{ ...job, id: "job" }] },
    { ...present, jobs: [{ ...job, ageMs: -1 }] },
    { ...present, active: 0 },
    { ...present, jobs: Array(activityJobLimit + 1).fill(job), active: activityJobLimit + 1 },
    { ...present, logs: "secret" },
    { at: 1, history: "absent", jobs: [job] },
    { at: 1, history: "stale", active: 0, jobs: [] },
    { history: "absent" },
    [present], null,
  ]) assert.throws(() => parseActivity(bad), TypeError);
});

test("provider startup takes repeated activity viewers and refuses a value that is not a provider ID", async t => {
  const { seed } = await enrollment(t);
  const other = (await providerIdentity(join(seed.home, "other"))).id;
  assert.equal(parseProviderOptions("up", []).activityViewers.size, 0);
  assert.deepEqual([...parseProviderOptions("join", ["--activity-viewer", seed.key.id, "--activity-viewer", other, "--activity-viewer", other]).activityViewers],
    [seed.key.id, other]);
  for (const value of ["studio", "SHA256:abc", ""]) {
    assert.throws(() => parseProviderOptions("up", ["--activity-viewer", value]), /--activity-viewer requires a provider ID/);
  }
});

test("the dashboard's reader uses the running provider's enrollment and key", { skip: unixSocketUnavailable }, async t => {
  const { seed, member } = await enrollment(t);
  const source = await member("source");
  const viewer = await member("viewer");
  seed.viewers.add(viewer.key.id);
  const job = await activeJob(t, seed.home);
  await control(t, viewer, seed.address);

  const before = await readdir(viewer.home);
  const results = await fleetActivity(viewer.home);
  assert.deepEqual(results.map(result => [result.source, result.state]), [[seed.key.id, "current"], [source.key.id, "unshared"]]);
  assert.deepEqual(results[0].activity.jobs.map(entry => entry.id), [job.id]);
  assert.deepEqual(await readdir(viewer.home), before, "reading creates no identity, history or other state in the viewer's home");
  assert.equal((await readProviderIdentity(viewer.home)).id, viewer.key.id);
  const empty = await mkdtemp(join(tmpdir(), "fabric-activity-empty-"));
  deferCleanup(t, () => rm(empty, { recursive: true, force: true }));
  await assert.rejects(fleetActivity(empty), /No running Fabric provider/);
  assert.deepEqual(await readdir(empty), []);
});

test("a fleet job shows the provider that admitted it while it runs, and leaves the reading when it ends", { skip: unixSocketUnavailable }, async t => {
  const { seed, member } = await enrollment(t);
  const controller = await member("controller");
  const viewer = await member("viewer");
  controller.viewers.add(viewer.key.id);
  await control(t, controller, seed.address);
  await control(t, viewer, seed.address);
  const controllerReading = async () => (await fleetActivity(viewer.home)).find(result => result.source === controller.key.id);
  using store = await history(controller.home);
  const recorded = Promise.withResolvers();
  let id;
  const run = store.track({ program: "secret-program", placement: "fleet", reason: "secret reason", workload: "secret-workload", mode: "fleet" }, t.signal, async job => {
    id = job.id;
    const queued = await controllerReading();
    assert.deepEqual(queued.activity.jobs.map(({ ageMs, ...rest }) => rest), [{ id, state: "starting", providers: [] }]);
    const update = fields => {
      job.update(fields);
      if (fields.state === "running") recorded.resolve();
    };
    return runFleet({ command: ["secret-program"], size: {} }, undefined, undefined,
      { signal: job.signal, stdout() {}, stderr() {}, report() {} },
      { home: controller.home, mounts: [], deadlineMs: 10_000, project: undefined, target: undefined, distributed: false, stdin: false,
        job: { id, update, exited: code => job.exited(code) } });
  });
  await Promise.race([recorded.promise, run.then(() => assert.fail("the job ended before its guest was recorded as running"))]);
  const admitted = [seed, controller, viewer].filter(candidate => candidate.guest.ran);
  assert.equal(admitted.length, 1);
  const running = await controllerReading();
  assert.deepEqual(running.activity.jobs.map(({ ageMs, ...rest }) => rest), [{ id, state: "running", providers: [admitted[0].key.id] }]);
  assert.equal(running.activity.active, 1);

  admitted[0].guest.release.resolve();
  assert.equal(await run, 0);
  const ended = await controllerReading();
  assert.deepEqual(ended.activity.jobs, []);
});

async function cli(t, home, args) {
  const child = spawn(process.execPath, [mainModule, ...args, "--listen", "127.0.0.1:0", "--no-announce", "--work-disk-mib", "256"],
    { env: { ...process.env, FABRIC_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
  deferCleanup(t, async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (child.exitCode === null && child.signalCode === null) await once(child, "close");
  });
  let out = "", err = "";
  child.stderr.on("data", chunk => { err += chunk; });
  await new Promise((resolve, reject) => {
    child.stdout.on("data", chunk => { out += chunk; if (/^Fabric .* at https:\/\/127\.0\.0\.1:\d+\r?\n/m.test(out)) resolve(); });
    child.once("close", code => reject(new Error(`provider exited ${code}: ${err}`)));
  });
}

function command(home, args, stdin = "ignore") {
  const child = spawn(process.execPath, [mainModule, ...args], { env: { ...process.env, FABRIC_HOME: home }, stdio: [stdin, "pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  const records = [];
  child.stdio[3].on("data", chunk => records.push(chunk));
  const started = Promise.withResolvers();
  child.stdout.setEncoding("utf8").on("data", chunk => {
    stdout += chunk;
    if (/^started\r?\n/m.test(stdout)) started.resolve();
  });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr, records: Buffer.concat(records) }));
  function waitForStart() {
    return Promise.race([started.promise, done.then(result => {
      assert.fail(`fabric ${args[0]} exited before reporting started (${result.signal ?? result.code}): ${result.stderr}`);
    })]);
  }
  return { child, done, waitForStart };
}

test("fabric on --workspace and fabric span show the providers that ran them to a viewer started with --activity-viewer", { skip: unixSocketUnavailable || needsFederationBuild }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "fabric-activity-cli-"));
  deferCleanup(t, () => rm(dir, { recursive: true, force: true }));
  const homes = { source: join(dir, "source"), viewer: join(dir, "viewer"), other: join(dir, "other") };
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const viewer = (await providerIdentity(homes.viewer)).id;
  await cli(t, homes.source, ["up", "--fabric-name", "fixture", "--name", "source", "--workspace", "app=" + workspace, "--activity-viewer", viewer]);
  for (const name of ["viewer", "other"]) {
    const invite = join(dir, name + ".invite");
    assert.equal((await command(homes.source, ["invite", "--out", invite]).done).code, 0);
    await cli(t, homes[name], ["join", "--invite-file", invite, "--name", name]);
  }
  const source = (await readProviderIdentity(homes.source)).id;
  const other = (await readProviderIdentity(homes.other)).id;
  const reading = async home => (await fleetActivity(home)).find(result => result.source === source);

  const hosted = command(homes.source, ["on", process.platform, "--workspace", "app", "--", "/bin/sh", "-c",
    "echo started; until [ -e release ]; do sleep 0.05; done; echo secret-program"]);
  let span;
  try {
    await hosted.waitForStart();
    span = command(homes.source, ["span", "--record-fd", "3", "--provider", "source", "--provider", "other", "--stdin",
      "--", "/bin/sh", "-c", "echo started; read line; echo secret-program"], "pipe");
    await span.waitForStart();

    const before = await readdir(homes.viewer);
    const shown = await reading(homes.viewer);
    assert.deepEqual(shown.activity.jobs.map(job => job.providers.toSorted()).sort(), [[source], [source, other].sort()].sort());
    assert.ok(shown.activity.jobs.every(job => job.state === "running"));
    for (const word of ["secret", workspace, "sleep", "/bin/sh"]) assert.ok(!JSON.stringify(shown).includes(word), word);
    assert.deepEqual(await readdir(homes.viewer), before);
    assert.deepEqual(await reading(homes.other), { source, state: "unshared" }, "a member the source did not list");
  } finally {
    span?.child.stdin.end("go\n");
    await writeFile(join(workspace, "release"), "");
    await Promise.all([hosted.done, span?.done]);
  }
  const host = await hosted.done;
  assert.equal(host.code, 0, host.stderr);
  const result = await span.done;
  assert.equal(result.code, 0, result.stderr);
  const receipt = jobReceipt(mainModule, { ...process.env, FABRIC_HOME: homes.source }, result.records);
  assert.deepEqual(receipt.members.map(member => member.provider.id).sort(), [source, other].sort());
  assert.deepEqual((await reading(homes.viewer)).activity.jobs, []);
});
