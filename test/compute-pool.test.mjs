import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
      api: 1, kernel: { cpuLimit: 256 }, freeCores, maxGuestMemoryMiB: 2048,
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
  assert.deepEqual(calls.map(call => call.options.cpus), [undefined, 12, 12, undefined]);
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
      api: 1, freeCores: 8, maxGuestMemoryMiB: 2048, kernel: { cpuLimit: 16 },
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
  for (const operation of [() => pool.plan({ cpus: 2 }), () => pool.run("uname")]) {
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
  assert.equal(await pool.run("uname", [], { cpus: 2 }), "fallback");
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

test("withdrawing a provider after acceptance leaves its job running", async () => {
  const { pool, add } = setup();
  const accepted = Promise.withResolvers();
  const caller = new AbortController();
  const remote = add("provider", 2);
  remote.url = "https://provider";
  let stream, submittedSignal;
  remote.fetch = async (url, init) => {
    if (url.pathname === "/v1/advert") return Response.json(await remote.advert());
    submittedSignal = init.signal;
    return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      stream.enqueue(new TextEncoder().encode('{"type":"accepted","id":"job"}\n'));
    } }));
  };
  const job = pool.run("uname", [], { cpus: 2, memoryMiB: 128, signal: caller.signal,
    onEvent: event => { if (event.type === "accepted") accepted.resolve(); } });
  await accepted.promise;
  assert.ok(pool.remove("provider"));
  assert.equal(submittedSignal, caller.signal);
  assert.equal(submittedSignal.aborted, false);
  stream.enqueue(new TextEncoder().encode('{"type":"result","result":{"exitCode":0}}\n'));
  stream.close();
  assert.equal((await job).exitCode, 0);
});

test("a job that cannot fit any one provider is never submitted", async () => {
  const { pool, add, calls } = setup();
  add("first", 2);
  add("second", 2);
  await assert.rejects(pool.run("true", [], { cpus: 3 }), { capability: "placement" });
  assert.deepEqual(calls, []);
});
