import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/runtime";
import { fabricRemotes } from "@fabric/client";
import { adoptFrom } from "@fabric/cli/sdk";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { startLoopbackFleet } from "../../packages/cli/src/loopback-fleet.ts";
import { createDemoHost } from "../application/host.mjs";
import { buildApplicationRelease, publisher } from "../application/release.mjs";

export async function startPeerApplication() {
  const { caller, directory, pin } = JSON.parse(process.env.FABRIC_COUNTER_DEMO);
  const { host } = await createDemoHost({
    id: "counters", directory, pins: [pin], cache: join(process.env.FABRIC_HOME, "cache"),
  });
  return { host, allow: new Set([caller]) };
}

async function consume(home, { createFabric, contracts, releasePin: pin }, request) {
  const from = "fleet-2";
  const Counter = contracts["demo.counter"];
  const pins = [pin];
  await using fabric = createFabric({ home });
  const ads = await fabric.capabilities.list();
  const counter = ads.find(ad => ad.name === "demo.counter");
  assert.equal(counter?.providerName, from);
  assert.ok(ads.every(ad => ad.providerId === counter.providerId));
  console.log("Advertised by", from, ads.map(ad => ad.name).join(", "));

  const gate = fabricRemotes({ pins, cache: join(home, "release-cache") });
  const policy = {
    name: "only_counter",
    beforeRequest(args) {
      if (args.id !== "team/counter") throw new Error("This consumer only loads team/counter");
      const { expose } = release.manifest.capabilities[counter.name];
      console.log("Consumer hook resolved", args.id, "to", expose);
      return { ...args, id: release.name + "/" + expose.slice(2) };
    },
  };
  const host = createInstance({ name: "counter_consumer", remotes: [], plugins: [gate, policy] });
  const release = await adoptFrom(gate, from, pin.artifactManifest, { home, capability: counter.name, contractVersion: 1 });
  const module = await host.loadRemote(request);
  const state = { count: 0 };
  const local = await module.open({ resources: { state } });
  try {
    assert.equal(await local.add(3), 3);
    assert.equal(state.count, 3);
    console.log("Loaded from", from, "and ran in the consumer. Local count", state.count);
  } finally {
    await local.close();
  }

  {
    await using owner = await fabric.services(from, "counters");
    const visits = await owner.create({ name: "visits", contract: Counter, release: pin.artifactManifest, resources: { state: "state" } });
    assert.equal(await visits.add(7), 7);
    {
      await using reader = await fabric.services(from, "counters");
      await assert.rejects(reader.attach("visits", Counter, "0".repeat(64)), { code: "release-mismatch" });
      const view = await reader.attach("visits", Counter, pin.artifactManifest);
      const remote = await view.read(null);
      assert.equal(remote, 7);
      const streamTrace = [];
      for await (const value of view.countdown(7, { onTrace: event => streamTrace.push(event) })) {
        assert.equal(value, 7);
        break;
      }
      assert.deepEqual(streamTrace.map(event => event.phase), ["requested", "settled"]);
      assert.equal(streamTrace[1].operation, "stream");
      assert.equal(streamTrace[1].items, 1);
      assert.equal(streamTrace[1].outcome, "returned");
      assert.equal(state.count, 3);
      console.log(`Second connection to ${from} read ${remote}. Local count stayed at ${state.count}.`);
    }
    const trace = [];
    assert.equal(await visits.read(null, { onTrace: event => trace.push(`${event.phase} ${event.verb} on ${event.provider.name}`) }), 7);
    console.log(`The service still held 7 after the reader left. Trace: ${trace.join(", ")}.`);
  }
  await using later = await fabric.services(from, "counters");
  await assert.rejects(later.attach("visits", Counter));
  console.log(`Closing the owner's session ended visits on ${from}.`);
}

if (import.meta.main) {
  const root = await mkdtemp(join(tmpdir(), "fabric-peer-demo-"));
  process.env.FABRIC_HOME = root;
  try {
    const directory = join(root, "release");
    const { digest } = await buildApplicationRelease(directory);
    const pin = { publisher, artifactManifest: digest };
    await using fleet = await startLoopbackFleet(new AbortController().signal);
    const caller = (await providerIdentity(fleet.home)).id;
    process.env.FABRIC_COUNTER_DEMO = JSON.stringify({ caller, directory, pin });
    await fleet.join("fleet-2", ["--publish-release", directory, "--application-host", import.meta.filename]);
    const output = join(root, "fabric.generated.ts");
    await symlink(resolve(import.meta.dirname, "../../node_modules"), join(root, "node_modules"), "dir");
    await fleet.run(["bindgen", "--out", output, "--pin", `${publisher}@${digest}`]);
    await consume(fleet.home, await import(pathToFileURL(output)), process.argv[2] ?? "team/counter");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
