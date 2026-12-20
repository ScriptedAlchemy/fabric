import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Substitute only the transport. The client still reads and validates the wire replies.
const tls = "@fabric/contract/membership-tls";
const transport = "data:text/javascript," + encodeURIComponent(`
  export * from "${import.meta.resolve(tls)}";
  export let pinnedRequest;
  export function use(request) { pinnedRequest = request; }
`);
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === tls && context.parentURL?.endsWith("/client/src/discovery-enrollment.ts")) {
    return { url: transport, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { use } = await import(transport);
const { membershipClient } = await import("../src/discovery-enrollment.ts");
hooks.deregister();

const seed = { id: "SHA256:" + "a".repeat(64), url: "https://192.0.2.1" };
const moved = { ...seed, url: "https://192.0.2.2" };
const access = { id: "SHA256:" + "b".repeat(64), credential: "c".repeat(43) };
const enrollment = { seed, access, fabricName: "test" };
const reply = body => ({ statusCode: 200, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } });
const snapshot = address => reply({ fabricName: "test", self: { ...address, name: "seed" }, providers: [] });

test("a delayed provider list cannot undo a seed relocation or redirect the next registration", async () => {
  const lookup = Promise.withResolvers(), searching = Promise.withResolvers(), held = Promise.withResolvers();
  const registrations = [];
  const client = membershipClient(enrollment, async () => {
    searching.resolve();
    return lookup.promise;
  });
  use(async (target, path) => {
    if (path === "/v1/membership/providers") {
      assert.equal(target, seed);
      return held.promise;
    }
    assert.equal(path, "/v1/membership/register");
    registrations.push(target.url);
    if (target === seed) throw new Error("offline");
    return reply({ id: access.id });
  });
  const register = () => client.register("https://192.0.2.3");
  const pending = register();
  await searching.promise;
  const list = client.providers();
  lookup.resolve(moved);
  await pending;
  assert.equal(client.seedAddress(), moved);
  held.resolve(snapshot(seed));
  assert.deepEqual(await list, [{ ...moved, name: "seed" }]);
  assert.equal(client.seedAddress(), moved);
  await register();
  assert.deepEqual(registrations, [seed.url, moved.url, moved.url]);
});

test("a provider list that relocates its own request still learns the seed's advertised links", async () => {
  const client = membershipClient(enrollment, async () => moved);
  const current = { ...moved, links: [{ url: moved.url, prefix: 24, mbps: null }] };
  use(async target => {
    if (target === seed) throw new Error("offline");
    return snapshot(current);
  });
  assert.deepEqual(await client.providers(), [{ ...current, name: "seed" }]);
  assert.deepEqual(client.seedAddress(), current);
});

test("a delayed list from the same URL cannot remove newer seed links", async () => {
  const held = Promise.withResolvers();
  const client = membershipClient(enrollment, async () => assert.fail("unexpected lookup"));
  const current = { ...seed, links: [{ url: moved.url, prefix: 24, mbps: null }] };
  use(() => held.promise);
  const delayed = client.providers();
  use(async () => snapshot(current));
  await client.providers();
  held.resolve(snapshot(seed));
  assert.deepEqual(await delayed, [{ ...current, name: "seed" }]);
  assert.deepEqual(client.seedAddress(), current);
});

test("after two seed moves a pending lookup for the original address cannot capture the new lookup", async () => {
  const latest = { ...seed, url: "https://192.0.2.3" };
  const found = Promise.withResolvers(), held = Promise.withResolvers(), started = Promise.withResolvers();
  const lookups = [];
  let live = moved;
  const client = membershipClient(enrollment, async target => {
    lookups.push(target.url);
    if (target.url === moved.url) return latest;
    if (lookups.length === 1) return moved;
    started.resolve();
    return held.promise;
  });
  use(async (target, path) => {
    if (target.url !== live.url) throw new Error("offline");
    if (path.endsWith("/providers")) return snapshot(live);
    found.resolve();
    await started.promise;
    return reply({ id: access.id });
  });
  const first = client.register("https://192.0.2.4");
  await found.promise;
  const stale = client.register("https://192.0.2.5");
  await first;
  assert.equal(client.seedAddress(), moved);
  live = latest;
  const listing = client.providers();
  // Both transport failures and their rediscovery calls run before the next turn.
  await new Promise(resolve => setImmediate(resolve));
  held.resolve(seed);
  await assert.rejects(stale, /offline/);
  assert.deepEqual(await listing, [{ ...latest, name: "seed" }]);
  assert.deepEqual(lookups, [seed.url, seed.url, moved.url]);
});
