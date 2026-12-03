import assert from "node:assert/strict";
import test from "node:test";
import { runIndependent } from "../federation/fabric/batch.mjs";
import { connect } from "../federation/fabric/client.mjs";

test("independent work stays on eligible single hosts and is never replayed after a disconnect", async () => {
  const calls = [];
  function provider(name, cores, active = 0) {
    return { url: "https://" + name, async capabilities() {
      return { active, limits: { concurrency: 1, oneHostCpus: cores, maxMemoryMiB: 512 } };
    }, async run(command, args, options) {
      calls.push([name, command, options.hosts]);
      if (command === "lost") throw Object.assign(new Error("lost"), { name: "ProviderDisconnected" });
      return name;
    } };
  }
  const jobs = [{ command: "wide", options: { cpus: 4 } }, { command: "lost" }, { command: "small" },
    { command: "oversized", options: { memoryMiB: 513 } }];
  const result = await runIndependent([provider("small", 1), provider("wide", 4), provider("busy", 8, 1)], jobs);
  assert.deepEqual(result.map(r => r.status), ["fulfilled", "rejected", "fulfilled", "rejected"]);
  assert.equal(result[0].value, "wide");
  assert.equal(calls.filter(c => c[1] === "lost").length, 1);
  assert.ok(calls.every(([host, , hosts]) => host !== "busy" && hosts === 1));
});

test("independent guests overlap within the remaining CPU and slot budgets", async () => {
  const first = Promise.withResolvers(), release = Promise.withResolvers();
  const waves = [];
  let cores = 0, guests = 0;
  const provider = {
    url: "https://host",
    async capabilities() { return { active: 1, freeCores: 3, limits: { concurrency: 3, oneHostCpus: 8, maxMemoryMiB: 512 } }; },
    async run(command, _args, options) {
      const count = options.cpus ?? 3;
      cores += count;
      guests++;
      waves.push([command, guests, cores]);
      if (command === "one") first.resolve();
      if (command === "two" || command === "one") await release.promise;
      cores -= count;
      guests--;
      return command;
    },
  };
  const jobs = [{ command: "two", options: { cpus: 2 } }, { command: "too-wide", options: { cpus: 4 } },
    { command: "all" }, { command: "one", options: { cpus: 1 } }];
  const result = runIndependent([provider], jobs);
  await first.promise;
  assert.deepEqual(waves, [["two", 1, 2], ["one", 2, 3]]);
  release.resolve();
  assert.deepEqual((await result).map(r => r.status), ["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  assert.deepEqual(waves.at(-1), ["all", 1, 3]);
});

test("a healthy provider completes work while another provider is still being discovered", async () => {
  const slow = { url: "https://slow", capabilities: ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) };
  const fast = { url: "https://fast", capabilities: async () => ({
    active: 0, freeCores: 2, limits: { concurrency: 2, oneHostCpus: 2, maxMemoryMiB: 512 },
  }), async run(command, _, { signal }) {
    assert.ok(!signal?.aborted);
    return command;
  } };
  assert.deepEqual(await runIndependent([slow, fast], [{ command: "true" }]), [{ status: "fulfilled", value: "true" }]);
});

test("explicit peers require primary admission and serialize only the selected physical origin", async () => {
  const requests = [];
  const api = connect("https://primary", { token: "primary-token", fetch: async (url, init) => {
    requests.push([url.pathname, init]);
    if (url.pathname === "/v1/advert") return Response.json({ api: 1, trustedPeers: ["https://secondary"] });
    return new Response(JSON.stringify({ type: "result", result: { exitCode: 0 } }) + "\n");
  } });
  const secondary = connect("https://secondary", { token: "secondary-token" });
  await api.run("true", [], { peers: [secondary] });
  const posted = JSON.parse(requests.at(-1)[1].body);
  assert.equal(posted.hosts, 2);
  assert.deepEqual(posted.peers, [{ provider: "https://secondary" }]);
  assert.ok(!JSON.stringify(posted).includes("token"));
  const posts = () => requests.filter(([path]) => path === "/v1/runs").length;
  await assert.rejects(api.run("true", [], { peers: ["https://other"] }), { name: "PeerNotTrusted" });
  await assert.rejects(api.run("true", [], { peers: [secondary, "https://third"] }), { capability: "topology" });
  await assert.rejects(api.run("true", [], { cpus: 3, peers: [{ url: secondary.url, cpus: 2 }] }),
    { capability: "peerCpuGrants" });
  assert.equal(posts(), 1);
  const old = connect("https://old", { token: "x", fetch: async url => {
    assert.equal(url.pathname, "/v1/advert");
    return new Response(null, { status: 404 });
  } });
  await assert.rejects(old.run("true", [], { peers: [secondary] }), { status: 404 });
});
