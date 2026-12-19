import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry } from "../src/discovery-registry.ts";
import { providerFixture } from "../../../test/provider-fixture.mjs";

async function owners(t) {
  const old = await providerFixture(t, { host: { name: "old" }, workspaces: { demo: process.cwd() } });
  const replacement = await providerFixture(t, { host: { name: "replacement" }, workspaces: { demo: process.cwd() } });
  const grants = new Map([old, replacement].map(provider => [provider.key.id, provider.token]));
  return { old, replacement, grant: async id => grants.get(id) };
}

function view(registry, id) {
  return registry.list().find(view => (view.state === "ready" ? view.capabilities.id : view.id) === id);
}

test("an offline member retains its workspace claim until the authority removes it", async t => {
  const { old, replacement, grant } = await owners(t);
  let members = [old.address], offline = false, unavailable = false;
  const registry = new ProviderRegistry({ localLinks: [], client: {
    async providers() { if (unavailable) throw new Error("Authority unavailable"); return members; },
    async grant(id) { if (offline && id === old.key.id) throw new Error("Offline"); return grant(id); },
  } });
  await registry.refresh();
  assert.equal(registry.owners().get("demo").owner, old.key.id);
  offline = true;
  members = [old.address, replacement.address];
  await registry.refresh();
  assert.equal(registry.owners().get("demo").error.kind, "ambiguous-owner");
  assert.deepEqual(view(registry, old.key.id).workspaces, ["demo"]);

  members = [replacement.address];
  await registry.refresh();
  assert.equal(registry.owners().get("demo").owner, replacement.key.id);
  assert.equal(registry.target(old.key.id), undefined);
  assert.equal(view(registry, old.key.id).why, "Provider is no longer enrolled");
  assert.equal(view(registry, old.key.id).workspaces, undefined);

  unavailable = true;
  await registry.refresh();
  assert.equal(registry.owners().get("demo").error.kind, "owner-unavailable");
  assert.deepEqual(view(registry, replacement.key.id).workspaces, ["demo"]);
});

test("a probe that finishes after membership removal cannot restore an old workspace claim", async t => {
  const { old, replacement, grant } = await owners(t);
  const probing = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  let members = [old.address];
  const registry = new ProviderRegistry({ localLinks: [], client: {
    async providers() { return members; },
    async grant(id) {
      if (id === old.key.id) { probing.resolve(); await release.promise; }
      return grant(id);
    },
  } });
  const pending = registry.refresh();
  await probing.promise;
  members = [replacement.address];
  await registry.refresh({ waitForUnreachable: false });
  assert.equal(registry.owners().get("demo").owner, replacement.key.id);
  release.resolve();
  await pending;
  assert.equal(registry.owners().get("demo").owner, replacement.key.id);
  assert.equal(registry.target(old.key.id), undefined);
  assert.equal(view(registry, old.key.id).workspaces, undefined);
});

test("an older membership response cannot restore a removed owner after a newer refresh", async t => {
  const { old, replacement, grant } = await owners(t);
  const requested = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve([old.address]));
  let hold = false;
  const registry = new ProviderRegistry({ localLinks: [], client: {
    async providers() {
      if (!hold) return [old.address];
      if (hold === "first") { hold = "second"; requested.resolve(); return release.promise; }
      return [replacement.address];
    }, grant,
  } });
  await registry.refresh();
  hold = "first";
  const pending = registry.refresh();
  await requested.promise;
  await registry.refresh({ waitForUnreachable: false });
  release.resolve([old.address]);
  await pending;
  assert.equal(registry.owners().get("demo").owner, replacement.key.id);
  assert.equal(view(registry, old.key.id).workspaces, undefined);
});
