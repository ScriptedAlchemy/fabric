import assert from "node:assert/strict";
import test from "node:test";
import { planLateJoin } from "../demos/fabric/late-join.mjs";
import { selectProviders } from "../federation/fabric/select-providers.mjs";

function fixture() {
  const origins = ["https://a.example", "https://b.example", "https://c.example"];
  const adverts = origins.map((origin, i) => ({
    api: 1, origin, host: "host-" + i, platform: i === 2 ? "darwin-arm64" : "linux-arm64",
    hardwareModel: i === 2 ? "Mac Studio" : "NVIDIA DGX Spark", kernel: { cpuHotplug: true, cpuLimit: 64, digest: "same" },
    memberGroups: true, peerCpuGrants: true, maxGuestCpus: 64, freeCores: 20, maxGuestMemoryMiB: 2048,
    lz4: true, roles: ["primary", "secondary"], trustedPeers: origins.filter(o => o !== origin),
    links: [{ kind: "tcp", prefix: 24, address: "10.0.0." + (i + 1) }],
  }));
  const initial = adverts.slice(0, 2);
  const plan = () => planLateJoin(initial, { plan: async options =>
    selectProviders(initial.map(advert => ({ name: advert.host, origin: advert.origin, advert })), options) }, async () => adverts[2]);
  return { adverts, plan };
}

test("the late-join Spark trial plans 20+20 online with only CPU 40 reserved", async () => {
  const { plan, adverts } = fixture();
  const { initialCpus, options } = await plan();
  assert.equal(initialCpus, 40);
  assert.equal(options.cpus, 41);
  assert.deepEqual(options.reserve, [{ slot: "expansion", cpus: 1 }]);
  assert.equal(options.memoryMiB, 2048);
  adverts[1].freeCores = 19;
  await assert.rejects(plan, /20 available CPUs each/);
  adverts[0].freeCores = 21;
  await assert.rejects(plan, /each grant 20 CPUs/);
});

test("the late-join Spark trial refuses a 40-present ceiling or an ineligible late member before submitting work", async () => {
  const { plan, adverts } = fixture();
  for (const advert of adverts) advert.maxGuestCpus = 40;
  await assert.rejects(plan, /41-CPU hot-add kernel/);
  for (const advert of adverts) advert.maxGuestCpus = 64;
  adverts[2].maxGuestMemoryMiB = 256;
  await assert.rejects(plan, /late provider must accept/);
  adverts[2].maxGuestMemoryMiB = 2048;
  adverts[2].links[0].address = "10.1.0.1";
  await assert.rejects(plan, /shared link/);
});

test("co-located and mixed starting providers keep the small guest", async () => {
  const { plan, adverts } = fixture();
  adverts[1].host = adverts[0].host;
  assert.equal((await plan()).options.cpus, 3);
  adverts[1].host = "mac";
  adverts[1].platform = "darwin-arm64";
  const { initialCpus, options } = await plan();
  assert.equal(initialCpus, 2);
  assert.equal(options.memoryMiB, 256);
});
