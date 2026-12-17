import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInstance } from "@module-federation/runtime";
import { fabricRemotes } from "@fabric/client";
import { adoptFrom, connectApplicationHost, createFabric } from "@fabric/cli/sdk";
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

async function consume(home, pin, request) {
  const from = "fleet-2";
  const pins = [pin];
  await using fabric = createFabric({ home, releases: { pins } });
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

  await using peer = await connectApplicationHost(from, "counters", { home });
  await peer.create({
    name: "visits", capability: counter.name, contractVersion: 1,
    release: pin.artifactManifest, resources: { state: "state" },
  });
  try {
    assert.equal(await peer.invoke("visits", "add", 7), 7);
    await using observer = await connectApplicationHost(from, "counters", { home });
    const remote = await observer.invoke("visits", "read", null);
    assert.equal(remote, 7);
    assert.equal(state.count, 3);
    console.log(`Second connection to ${from} read ${remote}. Local count stayed at ${state.count}.`);
  } finally {
    await peer.close("visits");
  }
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
    await consume(fleet.home, pin, process.argv[2] ?? "team/counter");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
