import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";
import { automaticProjectPlacement } from "../src/placement.ts";

function provider(name, capabilities = {}, capacity = {}) {
  const id = "SHA256:" + name[0].repeat(64);
  return { state: "ready", capabilities: { ...providerCapabilities, name, id, ...capabilities },
    offer: { ...offer, provider: id, ...capacity } };
}

const workload = "project-command";
const baseline = { workload, mode: "local", state: "succeeded", started: 0, finished: 100 };
const size = { cpus: 2, memoryMiB: 512 };
const stock = { native: false, architecture: undefined, allowSpan: true };

test("project auto tries Span after a local baseline and uses single fleet placement for prepare", async () => {
  const alpha = provider("alpha"), beta = provider("beta");
  const quiet = provider("charlie", { backends: [] }, { freeSlots: 0, freeCores: 0 });
  const providers = async () => [beta, quiet, alpha];
  assert.equal((await automaticProjectPlacement([], workload, size, stock, providers)).mode, "fleet");
  const run = await automaticProjectPlacement([baseline], workload, size, stock, providers);
  assert.equal(run.mode, "span");
  assert.deepEqual(run.members.map(({ name }) => name), ["alpha", "beta"]);
  assert.equal((await automaticProjectPlacement([baseline], workload, size, { ...stock, allowSpan: false }, providers)).mode, "fleet");
  assert.equal((await automaticProjectPlacement([baseline], workload, size, stock, async () => [alpha, quiet])).mode, "fleet");
  assert.equal((await automaticProjectPlacement([baseline], workload, size, stock, async () => [quiet])).mode, "local");
});

test("project auto requires native capacity and honors a selected guest platform", async () => {
  const roots = { cached: [], stagingBytes: 8192 };
  const amd64 = provider("alpha", { architecture: "amd64", backends: [nativeBackend] }, { roots });
  const arm64 = provider("beta", { backends: [nativeBackend] }, { roots });
  const refused = provider("charlie", { architecture: "amd64", backends: [nativeBackend], nativeAdmissionRefusal: "Work disk unavailable" }, { roots });
  const wasm = provider("delta", { architecture: "amd64" }, { roots });
  assert.equal((await automaticProjectPlacement([], workload, size, stock, async () => [refused])).mode, "local");
  const native = { ...stock, native: true, architecture: "amd64" };
  const fit = await automaticProjectPlacement([baseline], workload, size, native, async () => [arm64, amd64, refused, wasm]);
  assert.equal(fit.mode, "fleet");
  assert.equal(fit.architecture, "amd64");
  assert.equal((await automaticProjectPlacement([baseline], workload, size, native, async () => [arm64, refused, wasm])).mode, "local");
});

test("project auto leaves uncertain workloads local even when the fleet could admit them", async () => {
  const discover = async () => { throw new Error("Uncertain jobs must stay local before fleet discovery"); };
  for (const state of ["lost", "unknown"]) {
    const last = { ...baseline, state, mode: "fleet", started: 10, finished: 110 };
    const choice = await automaticProjectPlacement([last, baseline], workload, size, stock, discover);
    assert.equal(choice.mode, "local");
    assert.match(choice.reason, new RegExp(`status ${state}.*Check for side effects`));
  }
});
