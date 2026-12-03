import assert from "node:assert/strict";
import test from "node:test";
import { createComputePool } from "../federation/compute-pool.mjs";

function setup() {
  const entries = new Map(), calls = [];
  const pool = createComputePool({ credentialFor(origin, name) {
    assert.equal(origin, "https://" + name);
    return name + "-token";
  } });
  function snapshot(name) {
    const { exposes, entry } = entries.get(name);
    pool.plugin.afterLoadSnapshot({ host: runtime, moduleInfo: { name, entry },
      remoteSnapshot: { modules: exposes.map(moduleName => ({ moduleName })) } });
  }
  const runtime = {
    async preloadRemote([{ nameOrAlias }]) { snapshot(nameOrAlias); },
    async loadRemote(id) {
      const [name, expose] = id.split("/");
      assert.equal(expose, "compute");
      const remote = entries.get(name);
      assert.ok(remote.exposes.includes(expose));
      snapshot(name);
      return { async open(credential) {
        const url = "https://" + name;
        assert.equal(await credential(url), name + "-token");
        return { url, advert: () => remote.advert(), async run(cmd, args, options) {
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
    pool.plugin.registerRemote({ origin: runtime, remote: { name, entry: data.entry } });
    return data;
  }
  return { pool, add, calls };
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
