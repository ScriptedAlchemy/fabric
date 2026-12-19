import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { placeFleetJob } from "@fabric/client/provider-pool";
import { digest, nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";
import { placeEnvironment } from "../src/environment-placement.ts";

function provider(label, offered = {}, capabilities = {}) {
  const id = `SHA256:${label.repeat(64)}`;
  return { state: "ready", capabilities: { ...providerCapabilities, id, name: label, ...capabilities },
    offer: { ...offer, ...offered, provider: id } };
}

const config = { name: "work", placement: "fleet" };

test("a development Span requires every member to satisfy the requested host and architecture", () => {
  const native = { backends: [...providerCapabilities.backends, nativeBackend], platform: "linux" };
  const views = [provider("a", {}, native), provider("b", {}, native),
    provider("c", {}, { ...native, platform: "darwin" }), provider("d", {}, { ...native, architecture: "amd64" })];
  const span = { name: "work", placement: "span", requires: ["arm", "host=linux"], backend: "native-vm" };
  assert.deepEqual(placeEnvironment(span, views).providers.map(view => view.capabilities.name).sort(), ["a", "b"]);
  assert.throws(() => placeEnvironment({ ...span, members: ["a", "c"] }, views), /cannot admit/);
});

test("automatic environment placement favors observed spare CPU and breaks ties deterministically", () => {
  const busy = provider("a", { hostCpuPercent: 90, freeSlots: 3 });
  const quiet = provider("b", { hostCpuPercent: 20 });
  const tied = provider("c", { hostCpuPercent: 20 });
  const unsampled = provider("d");
  const select = views => placeEnvironment(config, views).providers[0].capabilities.id;
  assert.equal(select([busy, quiet, tied, unsampled]), quiet.capabilities.id);
  assert.equal(select([unsampled, tied, quiet, busy]), quiet.capabilities.id);
  assert.equal(select([unsampled, busy]), busy.capabilities.id);
});

test("an idle provider must still be able to admit an interactive guest", () => {
  const eligible = provider("a", { hostCpuPercent: 80 }, { directNetworking: true });
  const badOffers = [{ freeSlots: 0 }, { freeCores: 1 }, { freeMemoryMiB: 128 }, { freeGuestBudgetMiB: 256 }];
  const views = [eligible, provider("b", { hostCpuPercent: 0 }), ...badOffers.map((short, i) =>
    provider("cdef"[i], { hostCpuPercent: 0, ...short }, { directNetworking: true }))];
  assert.equal(placeEnvironment({ ...config, network: "direct", cpus: 2, memoryMiB: 512 }, views).providers[0].capabilities.id,
    eligible.capabilities.id);
  const pinned = { isolation: "guest", where: { kind: "provider", id: views[1].capabilities.id },
    network: "direct", command: "/bin/sh", args: [], cpus: 2, memoryMiB: 512 };
  assert.equal(placeFleetJob(pinned, views), undefined);
});

test("image-backed environments choose a compatible native Span host and reuse verified roots", () => {
  const root = { sha256: digest, archiveBytes: 512, imageBytes: 4096 };
  const native = { backends: [...providerCapabilities.backends, nativeBackend] };
  const warm = provider("a", { hostCpuPercent: 90, roots: { cached: [digest], stagingBytes: 0 } }, native);
  const cold = provider("b", { hostCpuPercent: 0, roots: { cached: [], stagingBytes: 4608 } }, native);
  const short = provider("c", { hostCpuPercent: 0, roots: { cached: [], stagingBytes: 4096 } }, native);
  const wrongPlatform = provider("d", warm.offer, { ...native, architecture: "amd64" });
  const diskRefusal = provider("e", warm.offer, { ...native, nativeAdmissionRefusal: "Cannot allocate work disks." });
  const wasm = provider("f", warm.offer);
  const image = { ...config, image: "example:latest", memoryMiB: 512 };
  const incompatible = [short, wrongPlatform, diskRefusal, wasm];
  assert.throws(() => placeEnvironment(image, incompatible, root), /No ready fleet provider/);
  assert.equal(placeEnvironment(image, [...incompatible, cold], root).providers[0].capabilities.id, cold.capabilities.id);
  assert.equal(placeEnvironment(image, [...incompatible, cold, warm], root).providers[0].capabilities.id, warm.capabilities.id);
  assert.equal(placeEnvironment({ ...image, cpus: 2 }, [warm, cold], root).providers[0].capabilities.id, cold.capabilities.id);
  assert.equal(placeEnvironment({ ...image, cpus: 2 }, [warm, short], root).providers[0].capabilities.id, warm.capabilities.id);
  assert.throws(() => placeEnvironment({ ...image, memoryMiB: 64 }, [warm, cold], root), /No ready fleet provider/);
  assert.throws(() => placeEnvironment({ ...config, memoryMiB: 4096 }, [wrongPlatform]), /No ready fleet provider/);
  assert.equal(placeEnvironment({ ...config, backend: "wasm" }, [diskRefusal]).providers[0].capabilities.id, diskRefusal.capabilities.id);
});

test("automatic Span environments choose compatible members with the preferred origin first", () => {
  const busy = provider("a", { hostCpuPercent: 95 });
  const quiet = provider("b", { hostCpuPercent: 10 });
  const full = provider("c", { hostCpuPercent: 0, freeSlots: 0 });
  const small = provider("d", { hostCpuPercent: 15 }, { limits: { ...providerCapabilities.limits, maxGuestMemoryMiB: 512 } });
  const span = { ...config, placement: "span" };
  const selection = placeEnvironment(span, [full, small, busy, quiet]);
  assert.deepEqual(selection.providers.map(view => view.capabilities.id), [quiet, busy, small].map(view => view.capabilities.id));
  assert.equal(selection.memoryMiB, 512);
  assert.throws(() => placeEnvironment(span, [full, quiet]), /at least two ready Span providers/);
});

test("an explicit Span refuses an unavailable, busy, incompatible or repeated member", () => {
  const busy = provider("a", { hostCpuPercent: 65 });
  const quiet = provider("b", { hostCpuPercent: 10 });
  const extra = provider("c", { hostCpuPercent: 1 });
  const full = provider("d", { freeSlots: 0 });
  const span = { ...config, placement: "span" };
  const views = [busy, quiet, extra, full];
  const select = members => placeEnvironment({ ...span, members }, views).providers.map(view => view.capabilities.id);
  assert.deepEqual(select([busy.capabilities.id, "b"]), [quiet.capabilities.id, busy.capabilities.id]);
  assert.throws(() => select(["a", "missing"]), /No ready provider named missing/);
  assert.throws(() => select(["a", "d"]), /Provider d cannot admit work/);
  assert.throws(() => select(["a", busy.capabilities.id]), /Select each Span provider once/);
  assert.throws(() => placeEnvironment({ ...span, members: ["a", "b"], backend: "native-vm" }, views), /Provider a cannot admit work/);
});
