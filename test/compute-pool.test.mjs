import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { connect } from "../federation/fabric/client.mjs";
import { createComputeServer } from "../federation/fabric/provider-http.mjs";
import { createComputePool } from "../federation/compute-pool.mjs";

const testToken = "pool-test-auth-token";

function setup(resolveToken = () => testToken) {
  const entries = new Map(), calls = [], credentials = [];
  const pool = createComputePool({ credentialFor(origin, name) {
    assert.equal(origin, entries.get(name).url ?? "https://" + name);
    credentials.push(name);
    return resolveToken(origin, name);
  } });
  function snapshot(name) {
    const { exposes, entry } = entries.get(name);
    pool.plugin.afterLoadSnapshot({ host: runtime, moduleInfo: { name, entry },
      remoteSnapshot: { modules: exposes.map(moduleName => ({ moduleName })) } });
  }
  const runtime = {
    options: { remotes: [] },
    async preloadRemote([{ nameOrAlias }]) { snapshot(nameOrAlias); },
    async loadRemote(id) {
      const [name, expose] = id.split("/");
      assert.equal(expose, "compute");
      const remote = entries.get(name);
      assert.ok(remote.exposes.includes(expose));
      snapshot(name);
      if (remote.beforeLoad) await remote.beforeLoad();
      return { async open(credential) {
        if (remote.open) return remote.open(credential);
        const url = remote.url ?? "https://" + name;
        const token = await credential(url);
        if (remote.url) return connect(url, { token, fetch: remote.fetch });
        assert.equal(token, testToken);
        return { url, advert: options => remote.advert(options), async run(cmd, args, options) {
          calls.push({ name, cmd, args, options });
          if (cmd === "disconnect") throw new Error("Guest outcome unknown");
          return name;
        } };
      } };
    },
  };
  function add(name, freeCores, exposes = ["compute"]) {
    const data = { exposes, entry: "https://" + name + "/mf-manifest.json", advert: async () => ({
      api: 1, kernel: { cpuLimit: 256 }, roles: ["primary"], freeCores, maxGuestMemoryMiB: 2048,
    }) };
    entries.set(name, data);
    const remote = { name, entry: data.entry };
    runtime.options.remotes = [...runtime.options.remotes.filter(r => r.name !== name), remote];
    pool.plugin.registerRemote({ origin: runtime, remote });
    return data;
  }
  return { pool, add, calls, credentials };
}

test("automatic placement sees new manifests, refreshes capacity and submits a command once", async () => {
  const { pool, add, calls } = setup();
  add("small", 2);
  add("python", 99, ["startup"]);
  assert.equal(await pool.run("uname", []), "small");
  const big = add("big", 18);
  assert.equal(await pool.run("uname", [], { cpus: 12 }), "big");
  await assert.rejects(pool.run("disconnect", [], { cpus: 12 }), /outcome unknown/);
  big.advert = async () => { throw new Error("Provider offline"); };
  assert.equal(await pool.run("uname", []), "small");
  assert.deepEqual(calls.map(x => x.name), ["small", "big", "big", "small"]);
  assert.ok(calls.every(x => x.options.hosts === 1 && !x.options.peers));
});

test("withdrawal during advert lookup applies before dispatch and re-registration restores membership", async () => {
  const { pool, add, calls } = setup();
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const remote = add("departing", 8);
  const advert = await remote.advert();
  remote.advert = () => { waiting.resolve(); return release.promise; };
  const running = pool.run("uname");
  await waiting.promise;
  assert.equal(pool.remove("departing"), true);
  release.resolve(advert);
  await assert.rejects(running, { capability: "placement" });
  assert.deepEqual(calls, []);
  add("departing", 8);
  assert.equal(await pool.run("uname"), "departing");
});

test("cancelling during discovery submits no command", async () => {
  const { pool, add, calls } = setup();
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  add("slow", 4).advert = () => { waiting.resolve(); return release.promise; };
  const controller = new AbortController();
  const planning = pool.run("example", [], { signal: controller.signal });
  await waiting.promise;
  controller.abort();
  await assert.rejects(planning, { name: "AbortError" });
  release.resolve();
  assert.deepEqual(calls, []);
});

test("a pool can attach to an existing Federation runtime and discover its registered manifests on first use", async () => {
  const registered = { name: "existing", entry: "https://existing/mf-manifest.json" };
  const runtime = {
    options: { remotes: [registered], plugins: [] },
    registerPlugins(plugins) { this.options.plugins.push(...plugins); },
    async preloadRemote() {
      this.options.plugins[0].afterLoadSnapshot({ host: this, moduleInfo: registered, remoteSnapshot: { modules: [{ moduleName: "compute" }] } });
    },
    async loadRemote() { return { open: async () => ({ url: "https://existing", advert: async () => ({
      api: 1, freeCores: 8, maxGuestMemoryMiB: 2048, roles: ["primary"], kernel: { cpuLimit: 16 },
    }) }) }; },
  };
  const options = { runtime, credentialFor: () => "key" };
  const pool = createComputePool(options);
  assert.deepEqual((await pool.plan()).map(x => [x.name, x.cpus]), [["existing", 8]]);
  assert.throws(() => createComputePool(options), /already has a compute pool/);
});

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  return "http://127.0.0.1:" + server.address().port;
}

const kernelPath = new URL("../build/unkernel.wasm", import.meta.url);

test("concurrent guests select the same offer, then one replans after admission refuses it", {
  skip: !existsSync(kernelPath) && "build/unkernel.wasm is not built",
}, async t => {
  const { createKernel } = await import("unkernel");
  const kernel = new Uint8Array(await readFile(kernelPath));
  const { pool, add } = setup();
  const selected = [], executions = [], responses = [];
  const bothSelected = Promise.withResolvers(), bothStarted = Promise.withResolvers();
  for (const name of ["one", "two"]) {
    const server = createComputeServer({ token: testToken, limits: { maxCpus: 1 }, capabilities: async () => ({}),
      async startJob({ command, args, cpus, memoryMiB }, { signal }) {
        executions.push([name, args[0]]);
        if (executions.length === 2) bothStarted.resolve();
        await bothStarted.promise;
        const vm = await createKernel({ kernel, worker: true, cpus, memoryMiB, signal });
        try { return await vm.exec(command, args); }
        finally { await vm.stop(); }
      } });
    const remote = add(name, 1);
    remote.url = await listen(t, server);
    remote.fetch = async (url, init) => {
      if (url.pathname !== "/v1/runs") {
        if (name === "two") await bothSelected.promise;
        return fetch(url, init);
      }
      selected.push(name);
      if (selected.length === 2) bothSelected.resolve();
      await bothSelected.promise;
      const response = await fetch(url, init);
      responses.push(response.status);
      return response;
    };
  }
  try {
    const results = await Promise.all(["first", "second"].map(word =>
      pool.run("echo", [word], { cpus: 1, memoryMiB: 128, signal: AbortSignal.timeout(15000) })));
    assert.deepEqual(results.map(result => [result.stdout, result.exitCode]), [["first\n", 0], ["second\n", 0]]);
    assert.equal(selected[0], selected[1]);
    assert.notEqual(selected[1], selected[2]);
    assert.deepEqual(responses.sort(), [200, 200, 429]);
    assert.deepEqual(executions.map(([name]) => name).sort(), ["one", "two"]);
    assert.deepEqual(executions.map(([, word]) => word).sort(), ["first", "second"]);
  } finally { bothStarted.resolve(); }
});

test("a structured capacity error in the accepted stream or an unauthorized run is final", async () => {
  for (const reply of [
    () => new Response('{"type":"accepted","id":"job"}\n{"type":"error","error":{"name":"Busy","status":429}}\n'),
    () => Response.json({ error: { name: "Busy" } }, { status: 401 }),
    () => new Response(null, { status: 429 }),
  ]) {
    const { pool, add } = setup(), posts = [];
    for (const name of ["a", "b"]) {
      const remote = add(name, 1);
      remote.url = "https://" + name;
      remote.fetch = async url => {
        if (url.pathname === "/v1/advert") return Response.json(await remote.advert());
        posts.push(name);
        return reply();
      };
    }
    await assert.rejects(pool.run("example"));
    assert.deepEqual(posts, ["a"]);
  }
});

function wireGroup(add, names, fetcher) {
  for (const [i, name] of names.entries()) {
    const member = add(name, 1);
    member.url = "https://" + name;
    member.advert = async () => ({
      api: 1, memberGroups: true, peerCpuGrants: true, freeCores: 1, maxGuestMemoryMiB: 128,
      kernel: { cpuLimit: 3, digest: "match" }, roles: i === 0 ? ["primary", "secondary"] : ["secondary"],
      trustedPeers: (i === 0 ? names.slice(1) : ["leader"]).map(peer => "https://" + peer),
      links: [{ kind: "tcp", address: "10.0.1." + (i + 1), prefix: 24 }],
    });
    member.fetch = (url, init) => fetcher(name, member, url, init);
  }
}

test("only an unconfigured pair with reciprocal direct RDMA offers requests pool defaults", async () => {
  const { pool, add } = setup(), posts = [];
  let direct = true;
  wireGroup(add, ["leader", "b", "c"], async (name, member, url, init) => {
    if (url.pathname === "/v1/advert") {
      const advert = await member.advert();
      advert.links = advert.links.map(link => ({ ...link, kind: "rdma", device: "test", port: 1, gidIndex: 0,
        direct: name === "leader" || direct }));
      return Response.json(advert);
    }
    posts.push(JSON.parse(init.body));
    return new Response('{"type":"result","result":{"exitCode":0}}\n');
  });
  for (const options of [{ cpus: 1 }, { cpus: 2 }, { hosts: 3, cpus: 3 }, { cpus: 2, policy: {} },
    { cpus: 2, policy: { holdUs: 0 } }, { cpus: 2, policy: { compression: "off" } }]) {
    await pool.run("true", [], options);
  }
  direct = false;
  await pool.run("true", [], { cpus: 2 });
  assert.deepEqual(posts.map(p => !!p.poolDefaults), [false, true, false, false, false, false, false]);
  assert.deepEqual(posts.slice(3, 6).map(p => p.policy), [{}, { holdUs: 0 }, { compression: "off" }]);
});

test("a refusing group member is replaced while the primary and healthy peer are retained", async () => {
  const { pool, add } = setup();
  const posts = [];
  let reportOrigin = true;
  wireGroup(add, ["leader", "a", "b", "c"], async (name, member, url, init) => {
    if (url.pathname === "/v1/advert") return Response.json(await member.advert());
    assert.equal(name, "leader");
    const { peers } = JSON.parse(init.body);
    posts.push(peers.map(p => p.provider));
    if (peers.some(p => p.provider === "https://b")) {
      return Response.json({ ...(reportOrigin && { refusedProvider: "https://b" }),
        error: { name: "InsufficientCores", refusedProvider: "https://a" } }, { status: 422 });
    }
    return new Response('{"type":"result","result":{"exitCode":0}}\n');
  });
  const options = { hosts: 3, cpus: 3, memoryMiB: 128 };
  assert.equal((await pool.run("example", [], options)).exitCode, 0);
  assert.deepEqual(posts, [["https://a", "https://b"], ["https://a", "https://c"]]);
  reportOrigin = false;
  posts.length = 0;
  await assert.rejects(pool.run("example", [], options), { name: "InsufficientCores", status: 422 });
  assert.deepEqual(posts, [["https://a", "https://b"]]);
});

test("a primary attributes a lease refusal to the server that answered", async t => {
  const unrelated = "http://other.invalid";
  const peer = await listen(t, createServer((request, response) => {
    assert.equal(request.url, "/v1/leases");
    response.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({
      error: { name: "Busy", message: "no slot", refusedProvider: unrelated },
    }));
  }));
  const primary = await listen(t, createComputeServer({ token: testToken, trustedPeers: [peer],
    peerKey: Buffer.alloc(32, 9), limits: { maxCpus: 2 }, host: { capabilities: { coherentPaging: { available: true } } },
    capabilities: async () => ({}), startJob: () => assert.fail("started a guest without its peer") }));
  await assert.rejects(connect(primary, { token: testToken }).run("example", [], { cpus: 2, peers: [peer] }),
    { name: "Busy", status: 409, refusedProvider: peer });
});

test("a fixed single-host fit dispatches while other adverts are pending and leaves queued providers untouched", async () => {
  const { pool, add, calls, credentials } = setup();
  const advertStarted = Promise.withResolvers(), openStarted = Promise.withResolvers(), release = Promise.withResolvers();
  const lateFinished = Promise.withResolvers();
  let lateCredentialError;
  add("unreachable", 99).advert = ({ signal }) => { advertStarted.resolve(signal); return release.promise; };
  add("late", 99).open = async credential => {
    openStarted.resolve();
    await release.promise;
    try { await credential("https://late"); }
    catch (error) { lateCredentialError = error; }
    finally { lateFinished.resolve(); }
  };
  const fast = add("fast", 4);
  const available = await fast.advert();
  fast.advert = async () => { await Promise.all([advertStarted.promise, openStarted.promise]); return available; };
  for (let n = 0; n < 13; n++) add("pending" + n, 9).advert = () => release.promise;
  add("queued", 9);

  const caller = new AbortController();
  try {
    assert.equal(await pool.run("uname", [], { cpus: 4, signal: caller.signal }), "fast");
    assert.equal((await advertStarted.promise).aborted, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.signal, caller.signal);
    assert.equal(caller.signal.aborted, false);
    assert.ok(!credentials.includes("queued"));
  } finally { release.resolve(available); }
  await lateFinished.promise;
  assert.equal(lateCredentialError?.name, "AbortError");
  assert.ok(!credentials.includes("late"));
});

test("deterministic planning and omitted CPU demand consider late offers", async () => {
  const { pool, add } = setup();
  const fast = add("z", 4), slow = add("a", 8);
  const small = await fast.advert(), large = await slow.advert();
  for (const operation of [() => pool.plan({ hosts: 1, cpus: 2 }), () => pool.run("uname")]) {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    fast.advert = () => { started.resolve(); return small; };
    slow.advert = () => release.promise;
    const result = operation();
    await started.promise;
    release.resolve(large);
    const value = await result;
    assert.equal(typeof value === "string" ? value : value[0].name, "a");
  }
});

test("withdrawing the winning member as the other probes cancel reselects before submission", async () => {
  const { pool, add, calls } = setup();
  const old = add("old", 2), fallback = add("fallback", 2);
  const available = await old.advert(), listening = Promise.withResolvers();
  old.advert = async () => { await listening.promise; return available; };
  let first = true;
  fallback.advert = ({ signal }) => {
    if (!first) return available;
    first = false;
    return new Promise(resolve => {
      signal.addEventListener("abort", () => { pool.remove("old"); resolve(available); }, { once: true });
      listening.resolve();
    });
  };
  assert.equal(await pool.run("uname", [], { cpus: 2, hosts: 1 }), "fallback");
  assert.deepEqual(calls.map(call => call.name), ["fallback"]);
});

test("withdrawal during module loading prevents access to credentials and the provider", async () => {
  const { add, pool, credentials } = setup();
  const started = Promise.withResolvers(), release = Promise.withResolvers(), returned = Promise.withResolvers();
  const remote = add("old", 1);
  remote.beforeLoad = async () => { started.resolve(); await release.promise; returned.resolve(); };
  let opened = false;
  remote.open = () => { opened = true; };
  const running = pool.run("uname");
  await started.promise;
  pool.remove("old");
  await assert.rejects(running, { capability: "placement" });
  release.resolve();
  await returned.promise;
  assert.deepEqual(credentials, []);
  assert.equal(opened, false);
});

test("an old registration cannot receive a pending credential after it is replaced or withdrawn and rejoined", async () => {
  for (const replace of [false, true]) {
    const started = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
    const { pool, add } = setup(() => { started.resolve(); return release.promise; });
    const old = add("member", 1);
    const delivered = [];
    old.open = async credential => {
      try {
        delivered.push(await credential("https://member"));
        return { url: "https://member", advert: () => delivered.push("advert") };
      } finally { finished.resolve(); }
    };
    const planning = pool.plan();
    await started.promise;
    if (replace) add("member", 2);
    else {
      assert.equal(pool.remove("member"), true);
      assert.equal(pool.add("member"), true);
      assert.equal(pool.add("member"), false);
      delete old.open;
    }
    await assert.rejects(planning, { capability: "placement" });
    release.resolve(testToken);
    await finished.promise;
    assert.deepEqual(delivered, []);
    assert.equal((await pool.plan())[0].cpus, replace ? 2 : 1);
  }
});

test("withdrawal during group preflight replans before POST and withdrawal after acceptance leaves the guest running", async () => {
  const { pool, add } = setup();
  const checking = Promise.withResolvers(), release = Promise.withResolvers(), accepted = Promise.withResolvers();
  const posts = [];
  const caller = new AbortController();
  let adverts = 0, stream, submittedSignal;
  wireGroup(add, ["leader", "a", "b"], async (name, member, url, init) => {
    if (url.pathname === "/v1/advert") {
      if (name === "leader" && ++adverts === 2) {
        checking.resolve(init.signal);
        await release.promise;
      }
      return Response.json(await member.advert());
    }
    posts.push(JSON.parse(init.body).peers.map(p => p.provider));
    submittedSignal = init.signal;
    return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      stream.enqueue(new TextEncoder().encode('{"type":"accepted","id":"job"}\n'));
    } }));
  });
  const job = pool.run("uname", [], { hosts: 2, cpus: 2, memoryMiB: 128, signal: caller.signal,
    onEvent: event => { if (event.type === "accepted") accepted.resolve(); } });
  const signal = await checking.promise;
  assert.equal(pool.remove("a"), true);
  assert.equal(signal.aborted, true);
  release.resolve();
  await accepted.promise;
  pool.remove("leader");
  assert.equal(submittedSignal, caller.signal);
  assert.equal(submittedSignal.aborted, false);
  stream.enqueue(new TextEncoder().encode('{"type":"result","result":{"exitCode":0}}\n'));
  stream.close();
  assert.equal((await job).exitCode, 0);
  assert.deepEqual(posts, [["https://b"]]);
});

test("NUMA, fixed residency and learned placement select N-way providers and send the chosen policy", async () => {
  const { pool, add } = setup();
  const posts = [];
  let supported = true, fixed = true;
  wireGroup(add, ["leader", "old", "b", "c"], async (name, member, url, init) => {
    if (url.pathname === "/v1/advert") {
      const advert = await member.advert();
      advert.freeCores = 4;
      if (supported) {
        advert.kernel.learnedPlacement = name !== "old";
        advert.kernel.shadowPlacement = name === "leader" || name === "b";
        if (fixed && name !== "old") advert.kernel.maxResidencyMembers = 4;
      }
      return Response.json(advert);
    }
    posts.push(JSON.parse(init.body));
    return new Response('{"type":"result","result":{"exitCode":0}}\n');
  });
  const policy = { placement: "learned" };
  assert.equal((await pool.plan({ cpus: 3 })).length, 1);
  assert.equal((await pool.plan({ cpus: 3, policy })).length, 2);
  assert.equal((await pool.run("true", [], { hosts: 3, cpus: 3, policy })).exitCode, 0);
  assert.deepEqual(posts[0].policy, policy);
  assert.deepEqual(posts[0].peers.map(p => p.provider), ["https://b", "https://c"]);
  for (const options of [{ hosts: 1 }, { cpus: 1 }, { hosts: 257 }, { hosts: 9, memoryMiB: 128 }, { memoryMiB: 4097 }]) {
    await assert.rejects(pool.run("true", [], { ...options, policy }), RangeError);
  }
  const numa = { placement: "numa", measure: false };
  assert.equal((await pool.run("true", [], { hosts: 3, cpus: 3, policy: numa })).exitCode, 0);
  assert.deepEqual(posts[1].policy, numa);
  assert.deepEqual(posts[1].peers, posts[0].peers);
  const residency = { placement: "residency", measure: false };
  assert.equal((await pool.run("true", [], { hosts: 3, cpus: 3, policy: residency })).exitCode, 0);
  assert.deepEqual(posts[2].policy, residency);
  assert.deepEqual(posts[2].peers, posts[0].peers);
  fixed = false;
  await assert.rejects(pool.run("true", [], { cpus: 3, policy: residency }), { capability: "residencyPlacement" });
  const shadow = { placement: "shadow" };
  assert.equal((await pool.run("true", [], { hosts: 2, cpus: 3, policy: shadow })).exitCode, 0);
  assert.deepEqual(posts.at(-1).policy, shadow);
  assert.equal(posts.at(-1).peers.length, 1);
  await assert.rejects(pool.run("true", [], { hosts: 3, cpus: 3, policy: shadow }), { capability: "shadowPlacement" });
  supported = false;
  await assert.rejects(pool.run("true", [], { cpus: 3, policy }), { capability: "learnedPlacement" });
  assert.equal(posts.length, 4);
});

test("reserved pool slots admit a newly registered remote after Linux boots", async () => {
  const { pool, add } = setup();
  const id = "11111111-2222-4333-8444-555555555555";
  const booted = Promise.withResolvers(), joined = Promise.withResolvers(), posts = [];
  let stream;
  const names = ["leader", "initial", "late"];
  const publish = (name, index) => {
    const member = add(name, 1);
    member.url = "https://" + name;
    const advert = { api: 1, memberGroups: true, peerCpuGrants: true, freeCores: 1, maxGuestMemoryMiB: 256,
      kernel: { cpuLimit: 3, digest: "same", cpuHotplug: true, learnedPlacement: true },
      roles: index === 0 ? ["primary", "secondary"] : ["secondary"],
      trustedPeers: names.filter(n => n !== name).map(n => "https://" + n),
      links: [{ kind: "tcp", address: "10.0.1." + (index + 1), prefix: 24 }] };
    member.fetch = async (url, init) => {
      if (url.pathname === "/v1/advert") return Response.json(advert);
      const body = JSON.parse(init.body);
      posts.push([name, url.pathname, body]);
      if (url.pathname.endsWith("/members")) return Response.json({ online: "0-2" });
      return new Response(new ReadableStream({ start(controller) {
        stream = controller;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "accepted", id }) + '\n{"type":"booted"}\n'));
      } }));
    };
  };
  publish("leader", 0); publish("initial", 1);
  const reserve = [{ slot: "expansion", cpus: 1 }];
  const run = pool.run("sh", [], { cpus: 3, hosts: 2, memoryMiB: 128, reserve, onEvent(event) {
    if (event.type === "booted") booted.resolve();
    if (event.type === "member-online") joined.resolve(event);
    if (event.type === "member-error") joined.reject(event.error);
  } });
  await booted.promise;
  publish("late", 2);
  assert.equal((await joined.promise).member.online, "0-2");
  stream.enqueue(new TextEncoder().encode('{"type":"result","result":{"exitCode":0}}\n'));
  stream.close();
  assert.equal((await run).exitCode, 0);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0][2].peers, [{ provider: "https://initial", cpus: 1 }]);
  assert.deepEqual(posts[0][2].reserve, reserve);
  assert.deepEqual(posts[1], ["leader", "/v1/runs/" + id + "/members", { slot: "expansion", provider: "https://late" }]);
});
