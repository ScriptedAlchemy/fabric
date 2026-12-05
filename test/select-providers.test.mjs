import assert from "node:assert/strict";
import test from "node:test";
import { selectProviders } from "../federation/fabric/select-providers.mjs";

function offer(name, { origin = "https://" + name, ...advert } = {}) {
  return { name, origin, advert: { api: 1, freeCores: 8, maxGuestMemoryMiB: 2048,
    kernel: { cpuLimit: 16 }, ...advert } };
}

test("selection uses one provider's available cores, memory and kernel ceiling", () => {
  const offers = [
    offer("a-idle", { freeCores: 16, maxGuestCpus: 6 }),
    offer("b-wide", { freeCores: 12, kernel: { cpuLimit: 10 } }),
    offer("c-no-memory", { freeCores: 100, maxGuestMemoryMiB: 64 }),
    offer("d-busy", { freeCores: 0 }),
  ];
  const best = selectProviders(offers, { memoryMiB: 128 });
  assert.equal(best.name, "b-wide");
  assert.equal(best.cpus, 10);
  assert.equal(selectProviders(offers, { cpus: 7, memoryMiB: 128 }).name, "b-wide");
  assert.equal(selectProviders(offers, { cpus: 6, memoryMiB: 128 }).name, "a-idle");
  assert.throws(() => selectProviders(offers, { cpus: 11, memoryMiB: 128 }), { capability: "placement" });
  assert.throws(() => selectProviders(offers, { memoryMiB: 2049 }), { capability: "placement" });
});

test("selection ignores malformed offers and deduplicates normalized origins", () => {
  const first = offer("alpha", { origin: "https://same:443/", freeCores: 2 });
  const alias = offer("beta", { origin: "https://same", freeCores: 15 });
  const next = offer("gamma", { origin: "https://z-last", freeCores: 4 });
  const invalid = [
    offer("api", { api: 2 }),
    offer("credential", { origin: "https://user:secret@host" }),
    offer("path", { origin: "https://host/path" }),
    offer("scheme", { origin: "file:///tmp" }),
    offer("missing-limit", { kernel: {} }),
  ];
  const offers = [next, alias, first, ...invalid];
  assert.equal(selectProviders(offers).name, "gamma");
  const chosen = selectProviders(offers, { cpus: 2 });
  assert.equal(chosen.name, "alpha");
  assert.equal(chosen.origin, "https://same");
});

test("invalid CPU and memory requests are rejected before selection", () => {
  assert.throws(() => selectProviders([], { cpus: 0 }), RangeError);
  assert.throws(() => selectProviders([], { memoryMiB: 63 }), RangeError);
  assert.throws(() => selectProviders([], { policy: { placement: "residency" } }), TypeError);
});
